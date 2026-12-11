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
		refuse: async () => undefined,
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

	it("ends the loop with the reason it ended for", async () => {
		const run = async (overrides: {
			sessionId?: string;
			shuttingDown?: boolean;
			verdict?: LoopConditionVerdict;
			iterations?: number;
		}) => {
			const loop: RpcLoop = {
				prompt: "work",
				limit: createLoopLimitRuntime({ kind: "iterations", iterations: overrides.iterations ?? 5 })!,
				sessionId: "s1",
				condition: overrides.verdict ? { command: "true", until: false } : undefined,
			};
			let current: RpcLoop | undefined = loop;
			const reasons: string[] = [];
			const replay = createRpcLoopReplay({
				current: () => current,
				end: (ended, reason) => {
					reasons.push(reason);
					if (current === ended) current = undefined;
				},
				session: { isStreaming: false, sessionId: overrides.sessionId ?? "s1", waitForIdle: async () => {} },
				isShuttingDown: () => overrides.shuttingDown ?? false,
				evaluateCondition: async () => overrides.verdict ?? { kind: "continue" },
				notice: () => {},
				refuse: async () => undefined,
				dispatch: async () => {},
			});
			await replay(loop);
			return reasons;
		};
		expect(await run({ sessionId: "s2" })).toEqual(["session_switched"]);
		expect(await run({ shuttingDown: true })).toEqual(["shutdown"]);
		expect(await run({ iterations: 0 })).toEqual(["limit"]);
		expect(await run({ verdict: { kind: "halt", message: "done" } })).toEqual(["condition"]);
		expect(await run({ verdict: { kind: "error", message: "broken" } })).toEqual(["condition_error"]);
		expect(await run({ verdict: { kind: "aborted" } })).toEqual(["stopped"]);
	});

	it("ends the loop with reason budget when the budget gate refused the iteration's request", async () => {
		const loop: RpcLoop = {
			prompt: "work",
			limit: createLoopLimitRuntime({ kind: "iterations", iterations: 5 })!,
			sessionId: "s1",
			costCapRefusalAtRunStart: undefined,
		};
		let current: RpcLoop | undefined = loop;
		const ended: Array<{ reason: string; message?: string }> = [];
		const dispatched: RpcLoop[] = [];
		const replay = createRpcLoopReplay({
			current: () => current,
			end: (done, reason, message) => {
				ended.push({ reason, message });
				if (current === done) current = undefined;
			},
			session: {
				isStreaming: false,
				sessionId: "s1",
				waitForIdle: async () => {},
				costCapRefusal: { message: "workflow-envelope: reserving 0.34 usd exceeds the admissible 0.05" },
			},
			isShuttingDown: () => false,
			evaluateCondition: async () => ({ kind: "continue" }),
			notice: () => {},
			// The pre-check alone would admit the next iteration.
			refuse: async () => undefined,
			dispatch: async replayed => {
				dispatched.push(replayed);
			},
		});
		await replay(loop);
		expect(dispatched).toEqual([]);
		expect(ended).toEqual([
			{ reason: "budget", message: expect.stringContaining("Loop stopped, not completed: workflow-envelope") },
		]);
	});
});
