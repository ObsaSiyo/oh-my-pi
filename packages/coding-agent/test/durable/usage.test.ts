import { describe, expect, it } from "bun:test";
import type { BotEvent } from "../../src/durable/types";
import { formatBudgetPair, runHistory, usageDelta, usageFromStats } from "../../src/durable/usage";

const ev = (type: BotEvent["type"], ts: number, data: Record<string, unknown>): BotEvent => ({
	ts,
	botId: "bot-a",
	type,
	data,
});
const usage = (cost: number) => ({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost });

describe("bot usage", () => {
	it("formats spend against a USD ceiling to cents", () => {
		expect(formatBudgetPair(0.4199, 5)).toBe("$0.42 / $5.00");
		expect(formatBudgetPair(12.5, 10)).toBe("$12.50 / $10.00");
	});

	it("never yields negative spend when the session total drops (compaction, new session)", () => {
		expect(usageDelta(usage(0.1), usage(0.5)).cost).toBe(0);
	});

	it("adds the subagent tree's spend beyond the task results already in the session's stats", () => {
		const tokens = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, total: 1100 };
		// $0.40 of the $0.671 is a finished blocking task; the tree (with a background subagent) spent $1.39.
		const usage = usageFromStats({
			tokens,
			cost: 0.671,
			taskResults: { cost: 0.4, tokens: 600 },
			subagentTree: { cost: 1.39, tokens: 9600 },
		});
		expect(usage?.cost).toBeCloseTo(1.661, 6);
		expect(usage?.total).toBe(1100 + 9000);
		// A tree no larger than the task results adds nothing: those children are already counted.
		const counted = usageFromStats({
			tokens,
			cost: 0.671,
			taskResults: { cost: 0.4, tokens: 600 },
			subagentTree: { cost: 0.4, tokens: 600 },
		});
		expect(counted).toMatchObject({ total: 1100, cost: 0.671 });
	});

	it("folds consecutive endpoint retries into one entry with a count", () => {
		const runs = runHistory([
			ev("run_end", 1, { wakeId: "w1", status: "retry", error: "busy: a" }),
			ev("run_end", 2, { wakeId: "w1", status: "retry", error: "busy: b" }),
			ev("run_end", 3, { wakeId: "w1", status: "retry", error: "busy: c" }),
			ev("run_end", 4, { wakeId: "w1", status: "completed" }),
		]);
		expect(runs).toEqual([
			{ wakeId: "w1", endedAt: 4, status: "completed" },
			{ wakeId: "w1", endedAt: 3, status: "retry", count: 3, error: "busy: c" },
		]);
	});

	it("pairs runs with their start, newest first, interrupted included", () => {
		const runs = runHistory([
			ev("run_start", 1, { wakeId: "w1" }),
			ev("run_end", 5, { wakeId: "w1", status: "completed", usage: usage(0.2) }),
			ev("run_start", 6, { wakeId: "w2" }),
			ev("interrupted", 9, { wakeId: "w2", reason: "child exited" }),
		]);
		expect(runs).toEqual([
			{ wakeId: "w2", startedAt: 6, endedAt: 9, status: "interrupted" },
			{ wakeId: "w1", startedAt: 1, endedAt: 5, status: "completed", usage: usage(0.2) },
		]);
	});
});
