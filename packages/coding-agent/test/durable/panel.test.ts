import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BotPanelDeps, loadBotPanel } from "../../src/durable/panel";
import { appendBotEvent, openBotStore, readBotEvents } from "../../src/durable/store";

let tmp: string;
let root: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-panel-"));
	root = path.join(tmp, "bots");
});
afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

function deps(observation?: Record<string, unknown>): BotPanelDeps & { reads: number } {
	const store = openBotStore(root);
	const d = {
		reads: 0,
		root,
		listBots: () => {
			d.reads++;
			return store.list();
		},
		pendingWakes: () => [],
		readEvents: (id: string, limit: number) => readBotEvents(id, { root, limit }),
		budget: async (workflowId: string) => ({
			workflowId,
			scope: "workflow" as const,
			unit: "usd" as const,
			period: null,
			ceiling: 5,
			reserved: 0,
			measured: 0,
			estimated: 0,
			unknown: 0,
			remaining: 5,
			provenance: "provider-measured" as const,
			status: "active" as const,
		}),
		host: async () => (observation ? { pid: 1, sessionId: "s1" } : undefined),
		automation: async () => ({ ok: true as const, value: { observation } }),
		pendingApprovals: async () => [],
		now: () => 100,
		readTaskFile: async (file: string) => (file.endsWith(".omp/tasks/cards.md") ? taskFile : undefined),
		commitsSince: async (_cwd: string, base: string) => (base === "sha-start" ? 8 : undefined),
	};
	return d;
}

let taskFile = "";

const u = (input: number, cost: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, total: input, cost });

describe("durable bots panel data", () => {
	it("reports ticked cards of the task file the run's prompt names and commits since the run started", async () => {
		taskFile = "# Cards\n- [x] 01 a\n- [X] 02 b\n- [x] 03 c\n- [x] 04 d\n- [ ] 05 e\n  - [ ] 06 f\nnot a card [x]\n";
		const store = openBotStore(root);
		const bot = await store.create({ name: "costbot", role: "r", cwd: tmp });
		await store.update(bot.id, { state: "running" }, bot.revision);
		const d = deps({ todos: { open: 5, done: 1, phases: 1 } });
		d.pendingWakes = () => [
			{
				id: "w1",
				botId: bot.id,
				dueAt: 0,
				source: { kind: "manual" },
				prompt: "Implement every card in .omp/tasks/cards.md, committing each.",
				requestId: "r1",
				status: "delivering",
				attempts: 0,
			},
		];
		await appendBotEvent(bot.id, "run_start", { wakeId: "w1", head: "sha-start" }, { root, now: () => 20 });
		const [row] = await loadBotPanel(d);
		expect(row).toMatchObject({
			todos: { done: 1, total: 6 },
			cards: { done: 4, total: 6, file: ".omp/tasks/cards.md" },
			commits: 8,
		});
	});

	it("reads nothing and returns no rows when no bot exists", async () => {
		const d = deps();
		expect(await loadBotPanel(d)).toEqual([]);
		expect(d.reads).toBe(0);
	});

	it("builds a running bot's row: run usage against the last recorded session total, budget, todos", async () => {
		const store = openBotStore(root);
		const bot = await store.create({ name: "triage", role: "r", cwd: tmp, workflowId: "wf" });
		await store.update(bot.id, { state: "running" }, bot.revision);
		await appendBotEvent(
			bot.id,
			"run_end",
			{ status: "completed", usage: u(100, 0.42), sessionUsage: u(500, 2) },
			{ root, now: () => 10 },
		);
		await appendBotEvent(bot.id, "run_start", { wakeId: "w2" }, { root, now: () => 20 });
		const d = deps({
			stats: { tokens: { input: 800, output: 0, cacheRead: 0, cacheWrite: 0, total: 800 }, cost: 2.5 },
			todos: { open: 4, done: 3, phases: 1 },
			subagentsRunning: 2,
			activeTool: { name: "bash" },
		});
		const [row] = await loadBotPanel(d);
		expect(row).toMatchObject({
			name: "triage",
			state: "running",
			runStartedAt: 20,
			runUsage: { input: 300, total: 300, cost: 0.5 },
			budget: { workflowId: "wf", spent: 0.42, ceiling: 5 },
			todos: { done: 3, total: 7 },
			subagents: 2,
			activity: "▸ bash",
		});
		expect(row.totals.cost).toBe(0.42);
	});
});
