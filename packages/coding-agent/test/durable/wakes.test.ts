import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyCatchUp, openWakeQueue } from "../../src/durable/wakes";

let root: string;
let now: number;
const clock = () => now;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "wakes-"));
	now = 1_000_000;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("wake queue", () => {
	it("survives a restart and is delivered once in effect", () => {
		const q1 = openWakeQueue({ root, now: clock });
		const w = q1.enqueueWake("bot-a", { dueAt: now + 10, source: { kind: "manual" }, prompt: "hi", requestId: "r1" });
		expect(q1.dueWakes(now)).toEqual([]);

		// process restarts before delivery
		const q2 = openWakeQueue({ root, now: clock });
		const due = q2.dueWakes(now + 10);
		expect(due.map(d => d.id)).toEqual([w.id]);
		q2.markDelivering(w.id);

		// crash mid-delivery: the wake stays `delivering` (the supervisor settles it as interrupted), never re-handed out
		const q3 = openWakeQueue({ root, now: clock });
		expect(q3.dueWakes(now + 10)).toEqual([]);
		expect(q3.get(w.id)?.status).toBe("delivering");
		q3.markDelivered(w.id);
		expect(q3.isDelivered("bot-a", "r1")).toBe(true);

		const q4 = openWakeQueue({ root, now: clock });
		expect(q4.dueWakes(now + 1000)).toEqual([]);
		// re-enqueue with the same request id does not duplicate
		const again = q4.enqueueWake("bot-a", { dueAt: now, source: { kind: "manual" }, prompt: "hi", requestId: "r1" });
		expect(again.id).toBe(w.id);
		expect(q4.list("bot-a")).toHaveLength(1);
	});

	it("ledger blocks a delivered request id even if the wake record says pending", () => {
		const q = openWakeQueue({ root, now: clock });
		const w = q.enqueueWake("bot-a", { dueAt: now, source: { kind: "manual" }, prompt: "x", requestId: "r2" });
		q.markDelivered(w.id);
		// simulate a torn write where the delivered status never landed
		fs.appendFileSync(path.join(root, "bot-a", "wakes.jsonl"), `${JSON.stringify({ ...w, status: "pending" })}\n`);
		expect(openWakeQueue({ root, now: clock }).dueWakes(now)).toEqual([]);
	});

	it("failed attempts retry; nextDueAt tracks the earliest pending", () => {
		const q = openWakeQueue({ root, now: clock });
		const a = q.enqueueWake("bot-a", { dueAt: 50, source: { kind: "manual" }, prompt: "a" });
		q.enqueueWake("bot-b", { dueAt: 20, source: { kind: "manual" }, prompt: "b" });
		expect(q.nextDueAt()).toBe(20);
		q.markDelivering(a.id);
		const f = q.markFailed(a.id, new Error("boom"));
		expect(f.status).toBe("pending");
		expect(f.attempts).toBe(1);
		expect(f.lastError).toBe("boom");
		expect(q.markFailed(a.id, "again", true).status).toBe("failed");
	});

	it("journals due, delivered and missed", () => {
		const events: string[] = [];
		const q = openWakeQueue({ root, now: clock, journal: (_b, type) => events.push(type) });
		const w = q.enqueueWake("bot-a", { dueAt: now, source: { kind: "manual" }, prompt: "x" });
		q.markDelivering(w.id);
		q.markDelivered(w.id);
		q.enqueueWake("bot-a", { dueAt: now, source: { kind: "routine" }, prompt: "y", missed: true });
		expect(events).toEqual(["wake_due", "wake_delivered", "wake_missed"]);
	});
});

describe("applyCatchUp", () => {
	const fires = [1, 2, 3, 4, 5];
	it("run_once keeps only the latest", () => {
		expect(applyCatchUp(fires, "run_once")).toEqual({ run: [5], missed: [1, 2, 3, 4] });
	});
	it("skip runs nothing", () => {
		expect(applyCatchUp(fires, "skip")).toEqual({ run: [], missed: fires });
	});
	it("run_all is bounded to the most recent N", () => {
		expect(applyCatchUp(fires, "run_all", 3)).toEqual({ run: [3, 4, 5], missed: [1, 2] });
		expect(applyCatchUp(fires, "run_all", 10)).toEqual({ run: fires, missed: [] });
	});
});
