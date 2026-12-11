/**
 * Replay of RPC's `loop_start` prompt after each idle `agent_end`: wait for idle, run the
 * `while`/`until` condition, consume one iteration of the budget, then send the next prompt.
 */
import type { LoopEndReason } from "../../automation/host";
import type { LoopConditionVerdict } from "../loop-condition";
import { consumeLoopLimitIteration, isLoopDurationExpired, isLoopLimitExhausted } from "../loop-limit";
import type { LoopConditionConfig, LoopLimitRuntime } from "../view-model/status-line/loop";

/** RPC-owned `loop_start` state. */
export interface RpcLoop {
	prompt: string;
	limit: LoopLimitRuntime;
	sessionId: string;
	/** `while`/`until` gate, run before each replay. */
	condition?: LoopConditionConfig;
	/** Stops the condition command in flight when the loop ends. */
	conditionAbort?: AbortController;
	/** A replay is between `agent_end` and dispatching its prompt. */
	replaying?: boolean;
	iterations?: number;
	/** The session's cost-gate refusal when the current run started; a newer one refused this run. */
	costCapRefusalAtRunStart?: { readonly message: string };
}

export interface RpcLoopReplayDeps {
	/** The active loop, if any. */
	current(): RpcLoop | undefined;
	/** End `loop` if it is still the active one, saying why. */
	end(loop: RpcLoop, reason: LoopEndReason, message?: string): void;
	session: {
		readonly isStreaming: boolean;
		readonly sessionId: string;
		/** The latest cost-gate refusal of the session's own requests. */
		readonly costCapRefusal?: { readonly message: string };
		waitForIdle(): Promise<void>;
	};
	isShuttingDown(): boolean;
	evaluateCondition(condition: LoopConditionConfig, signal: AbortSignal): Promise<LoopConditionVerdict>;
	notice(level: "info" | "error", message: string): void;
	/** Budget admission for the next iteration: the refusal reason, or undefined when admitted. */
	refuse(loop: RpcLoop): Promise<string | undefined>;
	/** Send the next iteration; the budget is already consumed. */
	dispatch(loop: RpcLoop): Promise<void>;
}

/** Returns the replay to schedule after each `agent_end` while a loop is active. */
export function createRpcLoopReplay(deps: RpcLoopReplayDeps): (loop: RpcLoop) => Promise<void> {
	const { session } = deps;
	/** Wait for idle, run the loop condition and consume an iteration; true when the replay should dispatch. */
	const prepare = async (loop: RpcLoop): Promise<boolean> => {
		// `isStreaming` can outlive `agent_end` during run teardown, and another turn (queued
		// follow-up, goal continuation) may take over: replay once the session is idle.
		await session.waitForIdle();
		if (deps.current() !== loop) return false;
		if (deps.isShuttingDown() || session.sessionId !== loop.sessionId) {
			deps.end(loop, deps.isShuttingDown() ? "shutdown" : "session_switched");
			return false;
		}
		// A budget gate refused the run that just ended: the loop stops on cost (never completes).
		const runRefusal = session.costCapRefusal;
		if (runRefusal && runRefusal !== loop.costCapRefusalAtRunStart) {
			const message = `Loop stopped, not completed: ${runRefusal.message}`;
			deps.end(loop, "budget", message);
			deps.notice("error", message);
			return false;
		}
		// An exhausted budget ends the loop before the condition command runs one last time for nothing.
		if (isLoopLimitExhausted(loop.limit) || isLoopDurationExpired(loop.limit)) {
			deps.end(loop, "limit");
			return false;
		}
		// Same gate as the TUI `/loop`: before the budget consume, so a halt never burns an iteration.
		if (loop.condition) {
			const controller = new AbortController();
			loop.conditionAbort = controller;
			const verdict = await deps.evaluateCondition(loop.condition, controller.signal).finally(() => {
				if (loop.conditionAbort === controller) loop.conditionAbort = undefined;
			});
			if (deps.current() !== loop || deps.isShuttingDown()) return false;
			if (verdict.kind !== "continue") {
				deps.end(
					loop,
					verdict.kind === "halt" ? "condition" : verdict.kind === "error" ? "condition_error" : "stopped",
				);
				if (verdict.kind !== "aborted") deps.notice(verdict.kind === "error" ? "error" : "info", verdict.message);
				return false;
			}
			// The condition awaited a child process: another turn may have started meanwhile.
			if (session.isStreaming) return false;
		}
		// Budget admission: a refused replay is dropped and reported, and the loop stops (never completes).
		const refusal = await deps.refuse(loop);
		if (deps.current() !== loop || deps.isShuttingDown()) return false;
		if (refusal !== undefined) {
			const message = `Loop stopped, not completed: ${refusal}`;
			deps.end(loop, "budget", message);
			deps.notice("error", message);
			return false;
		}
		if (!consumeLoopLimitIteration(loop.limit)) {
			deps.end(loop, "limit");
			return false;
		}
		return true;
	};
	return async loop => {
		if (deps.current() !== loop || loop.replaying) return;
		// Held until the next iteration is dispatched: a turn ending while this replay waits or runs
		// the condition must not start a second, concurrent replay.
		loop.replaying = true;
		try {
			if (!(await prepare(loop))) return;
		} finally {
			loop.replaying = false;
		}
		await deps.dispatch(loop);
	};
}
