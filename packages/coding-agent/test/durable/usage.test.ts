import { describe, expect, it } from "bun:test";
import type { BotEvent } from "../../src/durable/types";
import { formatBudgetPair, runHistory, usageDelta } from "../../src/durable/usage";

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
