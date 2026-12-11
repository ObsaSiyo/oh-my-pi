import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BotPanelDeps, loadBotDetail, loadBotPanel } from "../../src/durable/panel";
import { fillSubagentUsage } from "../../src/durable/subagent-usage";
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

function deps(observation?: Record<string, unknown>, subagents?: unknown[]): BotPanelDeps & { reads: number } {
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
			source: "workflow" as const,
			partial: 0,
			overrun: 0,
			spent: 0,
			byChannel: {},
			operations: [],
			provenanceCounts: { measured: 0, estimated: 0, unknown: 0 },
			historicalGap: 0,
			warnings: [],
			exclusions: [],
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
		automation: async (_pid: number, request: { op: string }) => ({
			ok: true as const,
			value: request.op === "subagents" && subagents ? { subagents, truncated: false } : { observation },
		}),
		fillSubagentUsage,
		pendingApprovals: async () => [],
		now: () => 100,
		readTaskFile: async (file: string) => (file.endsWith(".omp/tasks/cards.md") ? taskFile : undefined),
		commitsSince: async (_cwd: string, base: string) => (base === "sha-start" ? 8 : undefined),
	};
	return d;
}

let taskFile = "";

const u = (input: number, cost: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, total: input, cost });

/** A subagent session file whose own assistant calls spent `cost` over `tokens` tokens. */
async function sessionFile(name: string, tokens: number, cost: number): Promise<string> {
	const file = path.join(tmp, `${name}.jsonl`);
	const call = (share: number) =>
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				usage: { input: tokens * share, output: 0, cacheRead: 999, cacheWrite: 0, cost: { total: cost * share } },
			},
		});
	await Bun.write(file, `${JSON.stringify({ type: "session" })}\n${call(0.5)}\n${call(0.5)}\n`);
	return file;
}

async function runningBot(name: string) {
	const store = openBotStore(root);
	const bot = await store.create({ name, role: "r", cwd: tmp });
	await store.update(bot.id, { state: "running" }, bot.revision);
	return bot;
}

describe("durable bots panel live numbers", () => {
	// costbot on an older host: stats without `subagentTree` (own $0.797); background subagents carry
	// the rest. Card03 and Card04 sit idle with no usage in the op, only in their session files.
	async function costbot() {
		const bot = await runningBot("costbot");
		await appendBotEvent(bot.id, "run_start", { wakeId: "w1" }, { root, now: () => 20 });
		await appendBotEvent(bot.id, "run_baseline", { wakeId: "w1", sessionUsage: u(0, 0) }, { root, now: () => 21 });
		const subagents = [
			{ id: "Card01", status: "completed", tokens: 310_000, cost: 0.99 },
			{ id: "Card02", status: "completed", tokens: 2_900_000, cost: 8.91 },
			{ id: "Card03", status: "idle", sessionFile: await sessionFile("card03", 40_000, 0.25) },
			{ id: "Card04", status: "idle", sessionFile: await sessionFile("card04", 60_000, 0.5) },
			{ id: "Card05Presentation", status: "running", tokens: 90_000, cost: 0.3 },
		];
		const stats = {
			tokens: { input: 700_000, output: 45_000, cacheRead: 0, cacheWrite: 0, total: 745_000 },
			cost: 0.797,
		};
		return { bot, d: deps({ stats }, subagents) };
	}

	it("adds every subagent's usage to an older host's stats, and counts the active subagents", async () => {
		const { d } = await costbot();
		const [row] = await loadBotPanel(d);
		expect(row.inclSubagents).toBe(true);
		expect(row.runUsage?.cost).toBeCloseTo(0.797 + 0.99 + 8.91 + 0.25 + 0.5 + 0.3, 6);
		expect(row.runUsage?.total).toBe(745_000 + 310_000 + 2_900_000 + 40_000 + 60_000 + 90_000);
		// Card03, Card04 idle and Card05Presentation running.
		expect(row.subagents).toBe(3);
	});

	it("shows idle subagents' usage from their session files in the drill-down", async () => {
		const { bot, d } = await costbot();
		const detail = await loadBotDetail(d, bot.id);
		expect(detail?.subagents.map(s => [s.id, s.tokens, s.cost])).toEqual([
			["Card01", 310_000, 0.99],
			["Card02", 2_900_000, 8.91],
			["Card03", 40_000, 0.25],
			["Card04", 60_000, 0.5],
			["Card05Presentation", 90_000, 0.3],
		]);
	});

	it("does not count a blocking task's subagent twice: its result is already in the stats", async () => {
		const bot = await runningBot("blocker");
		await appendBotEvent(bot.id, "run_start", { wakeId: "w1" }, { root, now: () => 20 });
		await appendBotEvent(bot.id, "run_baseline", { wakeId: "w1", sessionUsage: u(0, 0) }, { root, now: () => 21 });
		await appendBotEvent(bot.id, "subagent_end" as never, { id: "Sync" }, { root, now: () => 30 });
		await appendBotEvent(bot.id, "tool_end" as never, { name: "task", status: "completed" }, { root, now: () => 31 });
		// The journal API tags ids; write the task call's id the way the child's journal does.
		const events = await readBotEvents(bot.id, { root });
		const toolEnd = events.find(e => (e.type as string) === "tool_end")!;
		const subEnd = events.find(e => (e.type as string) === "subagent_end")!;
		const d = deps(
			{ stats: { tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 }, cost: 2 } },
			[
				{ id: "Sync", status: "completed", parentToolCallId: "call-1", tokens: 50, cost: 1.5 },
				{ id: "Bg", status: "completed", parentToolCallId: "call-2", tokens: 10, cost: 0.4 },
			],
		);
		d.readEvents = async () =>
			events.map(e =>
				e === subEnd
					? { ...e, ids: { subagentId: "Sync" } }
					: e === toolEnd
						? { ...e, ids: { toolCallId: "call-1" } }
						: e,
			);
		const [row] = await loadBotPanel(d);
		expect(row.runUsage?.cost).toBeCloseTo(2.4, 6);
		expect(row.runUsage?.total).toBe(110);
	});

	// autonomybot one minute into a run on a resumed session: 21M tokens, $7.58 in total.
	const resumed = {
		tokens: { input: 21_000_000, output: 0, cacheRead: 0, cacheWrite: 0, total: 21_000_000 },
		cost: 7.58,
	};

	it("measures the run against the session total recorded when it started", async () => {
		const bot = await runningBot("autonomybot");
		await appendBotEvent(
			bot.id,
			"run_end",
			{ status: "completed", sessionUsage: u(20_000_000, 7.1) },
			{ root, now: () => 5 },
		);
		await appendBotEvent(bot.id, "run_start", { wakeId: "w2" }, { root, now: () => 20 });
		await appendBotEvent(
			bot.id,
			"run_baseline",
			{ wakeId: "w2", sessionUsage: u(20_900_000, 7.4) },
			{ root, now: () => 21 },
		);
		const [row] = await loadBotPanel(deps({ stats: resumed }));
		expect(row.runUsage?.total).toBe(100_000);
		expect(row.runUsage?.cost).toBeCloseTo(0.18, 6);
		expect(row.sessionUsage).toBeUndefined();
	});

	it("falls back to the previous run's session total, else shows the session total as such", async () => {
		const bot = await runningBot("autonomybot");
		await appendBotEvent(
			bot.id,
			"run_end",
			{ status: "completed", sessionUsage: u(20_900_000, 7.4) },
			{ root, now: () => 5 },
		);
		await appendBotEvent(bot.id, "run_start", { wakeId: "w2" }, { root, now: () => 20 });
		const [row] = await loadBotPanel(deps({ stats: resumed }));
		expect(row.runUsage?.cost).toBeCloseTo(0.18, 6);

		const other = await runningBot("fresh");
		await appendBotEvent(other.id, "run_start", { wakeId: "w3" }, { root, now: () => 20 });
		const rows = await loadBotPanel(deps({ stats: resumed }));
		const fresh = rows.find(r => r.name === "fresh")!;
		expect(fresh.runUsage).toBeUndefined();
		expect(fresh.sessionUsage).toMatchObject({ total: 21_000_000, cost: 7.58 });
	});
});

describe("durable bots activity line", () => {
	const MIN = 60_000;

	async function bot(name: string, state: "running" | "idle") {
		const store = openBotStore(root);
		const created = await store.create({ name, role: "r", cwd: tmp });
		await store.update(created.id, { state }, created.revision);
		// The previous run completed 10 minutes before `now`.
		await appendBotEvent(created.id, "run_start", { wakeId: "w1" }, { root, now: () => 0 });
		await appendBotEvent(
			created.id,
			"run_end",
			{ wakeId: "w1", status: "completed", usage: u(10, 0.42) },
			{ root, now: () => 7 * MIN },
		);
		return created;
	}

	async function activity(name: string, observation?: Record<string, unknown>): Promise<string | undefined> {
		const d = deps(observation);
		d.now = () => 10 * MIN;
		return (await loadBotPanel(d)).find(r => r.name === name)?.activity;
	}

	it("shows starting… for a run with no events yet, never the previous run's outcome", async () => {
		const b = await bot("fresh", "running");
		await appendBotEvent(b.id, "run_start", { wakeId: "w2" }, { root, now: () => 9 * MIN });
		expect(await activity("fresh", { stats: {} })).toBe("starting…");
		expect(await activity("fresh")).toBe("starting…");
	});

	it("shows the current run's latest tool with its args, or the first words of its latest message", async () => {
		const b = await bot("busy", "running");
		await appendBotEvent(b.id, "run_start", { wakeId: "w2" }, { root, now: () => 9 * MIN });
		await appendBotEvent(b.id, "tool_start" as never, { name: "bash", args: { text: "git status" } }, { root });
		expect(await activity("busy")).toBe("▸ bash git status");
		await appendBotEvent(
			b.id,
			"message" as never,
			{ role: "assistant", text: { text: "Card 03 is done,\nmoving on" } },
			{ root },
		);
		expect(await activity("busy")).toBe("Card 03 is done, moving on");
		expect(await activity("busy", { activeTool: { name: "edit", args: "src/a.ts" } })).toBe("▸ edit src/a.ts");
	});

	it("labels the last run when idle, with its reason when it did not complete", async () => {
		await bot("done", "idle");
		expect(await activity("done")).toBe("last run: completed 3m ago · $0.42");
		const b = await bot("cut", "idle");
		await appendBotEvent(b.id, "run_start", { wakeId: "w2" }, { root, now: () => 8 * MIN });
		await appendBotEvent(b.id, "interrupted", { wakeId: "w2", reason: "child exited" }, { root, now: () => 9 * MIN });
		expect(await activity("cut")).toBe("last run: interrupted 1m ago: child exited");
	});
});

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
