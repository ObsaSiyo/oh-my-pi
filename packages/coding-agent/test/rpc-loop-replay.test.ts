import { describe, expect, it } from "bun:test";
import type { LoopConditionVerdict } from "../src/modes/loop-condition";
import { createLoopLimitRuntime } from "../src/modes/loop-limit";
import { createRpcLoopReplay, type RpcLoop } from "../src/modes/rpc/rpc-loop-replay";

function setup() {
	const loop: RpcLoop = {
		prompt: "work",
		limit: createLoopLimitRuntime({ kind: "iterations", iterations: 5 })!,
		sessionId: "s1",
		condition: { command: "true", until: false },
	};
	let current: RpcLoop | undefined = loop;
	// The first evaluation waits on the test; later ones continue at once.
	const firstVerdict = Promise.withResolvers<LoopConditionVerdict>();
	const evaluating = Promise.withResolvers<void>();
	let evaluations = 0;
	const dispatched: RpcLoop[] = [];
	const replay = createRpcLoopReplay({
		current: () => current,
		end: ended => {
			if (current === ended) current = undefined;
		},
		session: { isStreaming: false, sessionId: "s1", waitForIdle: async () => {} },
		isShuttingDown: () => false,
		evaluateCondition: async () => {
			evaluations++;
			if (evaluations > 1) return { kind: "continue" };
			evaluating.resolve();
			return firstVerdict.promise;
		},
		notice: () => {},
		dispatch: async replayed => {
			dispatched.push(replayed);
		},
	});
	return { loop, replay, firstVerdict, evaluating: evaluating.promise, dispatched, evaluations: () => evaluations };
}

describe("RPC loop replay", () => {
	it("ignores a turn that ends while the condition runs instead of starting a second replay", async () => {
		const { loop, replay, firstVerdict, evaluating, dispatched, evaluations } = setup();
		const first = replay(loop);
		await evaluating;
		// Another turn ended while the condition is pending.
		const second = replay(loop);
		firstVerdict.resolve({ kind: "continue" });
		await Promise.all([first, second]);
		expect(evaluations()).toBe(1);
		expect(dispatched).toEqual([loop]);
	});
});
