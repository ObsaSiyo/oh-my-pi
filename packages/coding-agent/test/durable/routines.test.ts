import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openRoutineStore, RoutineLimitError, type RoutineStore } from "../../src/durable/routines";
import { openWakeQueue } from "../../src/durable/wakes";

const MIN = 60_000;
const BOT = "bot-a";
let root: string;
let now: number;
const approved = new Set<string>();

function open(opts: { maxRoutines?: number } = {}): RoutineStore {
	const queue = openWakeQueue({ root, now: () => now });
	return openRoutineStore({
		root,
		queue,
		now: () => now,
		tz: "UTC",
		isApproved: async (botId, id) => botId === BOT && approved.has(id),
		...opts,
	});
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "routines-"));
	now = Date.parse("2026-01-01T00:00:00Z");
	approved.clear();
	approved.add("ok-1");
	approved.add("ok-2");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const every = (everyMs: number) => ({ kind: "interval" as const, everyMs });

describe("routines", () => {
	it("creation requires an approved inbox item, used once", async () => {
		const s = open();
		await expect(s.createRoutine(BOT, { name: "r", schedule: every(MIN), prompt: "p" }, "nope")).rejects.toThrow(
			/approved/,
		);
		await s.createRoutine(BOT, { name: "r", schedule: every(MIN), prompt: "p" }, "ok-1");
		await expect(s.createRoutine(BOT, { name: "r2", schedule: every(MIN), prompt: "p" }, "ok-1")).rejects.toThrow(
			/already used/,
		);
		await expect(
			s.createRoutine(BOT, { name: "bad", schedule: { kind: "cron", expr: "nope" }, prompt: "p" }, "ok-2"),
		).rejects.toThrow();
	});

	it("enforces the per-bot limit", async () => {
		const s = open({ maxRoutines: 2 });
		for (const id of ["a", "b", "c"]) approved.add(id);
		await s.createRoutine(BOT, { name: "a", schedule: every(MIN), prompt: "p" }, "a");
		await s.createRoutine(BOT, { name: "b", schedule: every(MIN), prompt: "p" }, "b");
		await expect(s.createRoutine(BOT, { name: "c", schedule: every(MIN), prompt: "p" }, "c")).rejects.toBeInstanceOf(
			RoutineLimitError,
		);
		expect(s.listRoutines(BOT)).toHaveLength(2);
	});

	it("fires on time once per fire, idempotent across repeated ticks and restarts", async () => {
		const s = open();
		await s.createRoutine(BOT, { name: "r", schedule: { kind: "cron", expr: "*/5 * * * *" }, prompt: "go" }, "ok-1");
		now += 5 * MIN;
		const w = s.fireRoutines();
		expect(w).toHaveLength(1);
		expect(w[0].source).toEqual({ kind: "routine", ref: s.listRoutines(BOT)[0].id });
		expect(s.fireRoutines()).toEqual([]);
		expect(open().fireRoutines()).toEqual([]);
		expect(open().queue.dueWakes(now)).toHaveLength(1);
	});

	it.each([
		["run_once", 1, 9],
		["skip", 0, 10],
		["run_all", 3, 7],
	] as const)("catch-up %s after downtime runs %i, marks %i missed", async (catchUp, runs, missed) => {
		const s = open();
		await s.createRoutine(BOT, { name: "r", schedule: every(10 * MIN), prompt: "p", catchUp, catchUpMax: 3 }, "ok-1");
		// host down for 100 minutes + a bit: all 10 fires are past the grace window
		now += 105 * MIN;
		const q = open();
		expect(q.fireRoutines()).toHaveLength(runs);
		const all = q.queue.list(BOT);
		expect(all.filter(w => w.status === "missed")).toHaveLength(missed);
		expect(q.queue.dueWakes(now)).toHaveLength(runs);
	});

	it("an on-time fire supersedes overdue ones under run_once", async () => {
		const s = open();
		await s.createRoutine(BOT, { name: "r", schedule: every(10 * MIN), prompt: "p" }, "ok-1");
		now += 30 * MIN;
		const run = s.fireRoutines();
		expect(run.map(w => w.dueAt)).toEqual([now]);
	});

	it("pause stops fires; resume does not replay the paused window; remove deletes", async () => {
		const s = open();
		const r = await s.createRoutine(BOT, { name: "r", schedule: every(MIN), prompt: "p" }, "ok-1");
		s.pauseRoutine("r", BOT);
		now += 10 * MIN;
		expect(s.fireRoutines()).toEqual([]);
		s.resumeRoutine(r.id);
		expect(s.fireRoutines()).toEqual([]);
		now += MIN;
		expect(s.fireRoutines()).toHaveLength(1);
		s.removeRoutine(r.id);
		expect(s.listRoutines(BOT)).toEqual([]);
	});
});
