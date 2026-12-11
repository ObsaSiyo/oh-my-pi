import { describe, expect, it } from "bun:test";
import { parseRpcLoopLimit } from "../src/modes/rpc/rpc-mode";

describe("parseRpcLoopLimit", () => {
	it("accepts exactly one positive bound", () => {
		expect(parseRpcLoopLimit(3, undefined)).toEqual({ kind: "iterations", iterations: 3 });
		expect(parseRpcLoopLimit(undefined, 1500)).toEqual({ kind: "duration", durationMs: 1500 });
	});

	it("rejects missing, doubled, or non-positive bounds", () => {
		for (const [iterations, durationMs] of [
			[undefined, undefined],
			[2, 1000],
			[0, undefined],
			[1.5, undefined],
			["3", undefined],
			[undefined, 0],
			[undefined, -5],
			[undefined, Number.POSITIVE_INFINITY],
		] as const) {
			expect(typeof parseRpcLoopLimit(iterations, durationMs)).toBe("string");
		}
	});
});
