import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { appendBotEvent, openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";
import { followEvents, nextRoutineFire, statusRows, type SurfaceDeps } from "../../src/durable/surfaces";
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

describe("follow", () => {
	it("merges bot journals in time order, keyed by bot", async () => {
		await appendBotEvent(a, "run_start", { n: 1 }, { root, now: () => 10 });
		await appendBotEvent(b, "run_start", { n: 2 }, { root, now: () => 15 });
		await appendBotEvent(a, "run_end", { n: 3 }, { root, now: () => 30 });
		await appendBotEvent(b, "run_end", { n: 4 }, { root, now: () => 20 });
		const events = await followEvents(deps);
		expect(events.map(e => [e.botId, e.data.n])).toEqual([
			[a, 1],
			[b, 2],
			[b, 4],
			[a, 3],
		]);
		expect((await followEvents(deps, { limit: 1 })).map(e => e.data.n)).toEqual([4, 3]);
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
