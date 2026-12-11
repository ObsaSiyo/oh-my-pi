import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { COST_EXCLUSIONS } from "../../src/budget/visibility";
import { appendBotEvent, openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";
import { formatStatusRow, nextRoutineFire, statusRows, type SurfaceDeps } from "../../src/durable/surfaces";
import { openWakeQueue } from "../../src/durable/wakes";

let tmp: string;
let root: string;
let deps: SurfaceDeps;
let a: string;
let b: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-surfaces-"));
	root = path.join(tmp, "bots");
	setBotsRoot(root);
	const store = openBotStore(root, () => 1);
	a = (await store.create({ name: "a", role: "r", cwd: tmp, workflowId: "wf-a" })).id;
	b = (await store.create({ name: "b", role: "r", cwd: tmp })).id;
	const queue = openWakeQueue({ root, now: () => 1 });
	queue.enqueueWake(a, { dueAt: 500, source: { kind: "manual" }, prompt: "later" });
	queue.enqueueWake(a, { dueAt: 200, source: { kind: "manual" }, prompt: "sooner" });
	deps = {
		listBots: () => store.list(),
		pendingWakes: id => queue.list(id),
		readEvents: (id, limit) => readBotEvents(id, { root, limit }),
		budget: async workflowId => ({
			workflowId,
			scope: "workflow",
			unit: "usd",
			period: null,
			ceiling: 10,
			reserved: 0,
			measured: 3,
			estimated: 0,
			unknown: 0,
			remaining: 7,
			provenance: "provider-measured",
			status: "active",
			partial: 0,
			overrun: 0,
			exclusions: [...COST_EXCLUSIONS],
			source: "workflow",
			spent: 3,
			byChannel: { main: 3 },
			operations: [],
			provenanceCounts: { measured: 1, estimated: 0, unknown: 0 },
			historicalGap: 0,
			warnings: [],
		}),
	};
});

afterEach(async () => {
	setBotsRoot(undefined);
	await fs.rm(tmp, { recursive: true, force: true });
});

describe("status rows", () => {
	it("report state, earliest pending wake, budget and last run result", async () => {
		await appendBotEvent(a, "run_end", { result: "old" }, { root, now: () => 10 });
		await appendBotEvent(a, "run_end", { result: "done" }, { root, now: () => 20 });
		await appendBotEvent(a, "wake_due", {}, { root, now: () => 30 });
		const rows = await statusRows(deps);
		const ra = rows.find(r => r.id === a)!;
		expect(ra).toMatchObject({ state: "idle", nextWakeAt: 200, lastResult: { ts: 20, data: { result: "done" } } });
		expect(ra.budget).toEqual({ workflowId: "wf-a", unit: "usd", ceiling: 10, remaining: 7, status: "active" });
		const rb = rows.find(r => r.id === b)!;
		expect(rb.nextWakeAt).toBeUndefined();
		expect(rb.budget).toBeUndefined();
	});
});

describe("bot usage from the journal", () => {
	it("sums every recorded run_end usage into the row and the CLI line", async () => {
		const u = (input: number, cost: number) => ({
			input,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			total: input + 10,
			cost,
		});
		await appendBotEvent(a, "run_end", { status: "completed", usage: u(100, 0.12) }, { root, now: () => 10 });
		await appendBotEvent(a, "run_end", { status: "failed", error: "boom" }, { root, now: () => 20 });
		await appendBotEvent(a, "run_end", { status: "completed", usage: u(900, 0.3) }, { root, now: () => 30 });
		const ra = (await statusRows(deps)).find(r => r.id === a)!;
		expect(ra.usage).toEqual({
			runs: 2,
			input: 1000,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			total: 1020,
			cost: 0.42,
		});
		expect(formatStatusRow(ra)).toContain("cost: $0.42  tokens: 1K");
		expect((await statusRows(deps)).find(r => r.id === b)!.usage.runs).toBe(0);
	});
});

describe("next routine fire", () => {
	const routine = (
		schedule: { kind: "interval"; everyMs: number } | { kind: "cron"; expr: string },
		enabled = true,
	) => ({
		id: "rt-1",
		botId: "bot-x",
		name: "r",
		schedule,
		prompt: "p",
		allowedEffects: [],
		catchUp: "run_once" as const,
		enabled,
	});

	it("counts an active routine's next fire as the bot's next wake", async () => {
		const rows = await statusRows({ ...deps, nextRoutineFire: id => (id === b ? 900 : 100) });
		expect(rows.find(r => r.id === b)?.nextWakeAt).toBe(900);
		expect(rows.find(r => r.id === a)?.nextWakeAt).toBe(100);
	});

	it("takes the earliest of cron and interval routines; intervals continue from their last fire", () => {
		const now = Date.UTC(2026, 0, 1, 10, 30);
		const lastFire = { dueAt: now - 60_000, source: { kind: "routine" as const, ref: "rt-1" } };
		expect(nextRoutineFire([routine({ kind: "interval", everyMs: 300_000 })], [lastFire], now)).toBe(now + 240_000);
		expect(nextRoutineFire([routine({ kind: "cron", expr: "0 11 * * *" })], [], now, "UTC")).toBe(
			Date.UTC(2026, 0, 1, 11, 0),
		);
		expect(nextRoutineFire([routine({ kind: "cron", expr: "0 11 * * *" }, false)], [], now, "UTC")).toBeUndefined();
	});
});
