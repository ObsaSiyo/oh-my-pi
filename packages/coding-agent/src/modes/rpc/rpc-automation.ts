/**
 * The local automation endpoint for an RPC host (`set_automation`, `automation.localEndpoint`).
 *
 * Same endpoint and confirmation policy as interactive mode ({@link startAutomationHost}): an
 * `automation_request` handler decides first, otherwise the RPC client is asked with an
 * `extension_ui_request` confirm. Loop and goal ops drive RPC's own `loop_start` state and
 * goal controller.
 */
import { type AutomationHost, type AutomationHostAdapter, startAutomationHost } from "../../automation/host";
import type { AutomationLoopState } from "../../automation/local-endpoint";
import type { AgentSession } from "../../session/agent-session";
import { describeLoopCondition } from "../loop-condition";
import { describeLoopLimit, type LoopLimitConfig } from "../loop-limit";
import type { LoopConditionConfig } from "../view-model/status-line/loop";
import type { RpcGoalController } from "./rpc-goal";

export interface RpcAutomationDeps extends Pick<
	AutomationHostAdapter,
	"confirm" | "isShuttingDown" | "interrupt" | "sendPrompt" | "endpointOptions" | "journalOptions"
> {
	session: AgentSession;
	/** RPC's `loop_start` state. */
	loop: {
		state(): AutomationLoopState | null;
		start(prompt: string, limit: LoopLimitConfig, condition?: LoopConditionConfig): Promise<void>;
		stop(): void;
	};
	goal: Pick<RpcGoalController, "handle">;
	/** Report a host-side warning to the client. */
	warn(message: string): void;
	onPublished?(endpoint: string): void;
}

export function startRpcAutomationHost(deps: RpcAutomationDeps): AutomationHost {
	const { session, goal } = deps;
	const goalError = (error: unknown) =>
		({ ok: false, error: "unavailable", message: error instanceof Error ? error.message : String(error) }) as const;
	return startAutomationHost({
		sessionId: () => session.sessionManager.getSessionId(),
		session: () => session,
		interrupt: deps.interrupt,
		confirm: deps.confirm,
		isShuttingDown: deps.isShuttingDown,
		loop: deps.loop.state,
		sendPrompt: deps.sendPrompt,
		endpointOptions: deps.endpointOptions,
		journalOptions: deps.journalOptions,
		controls: ({ approve, refusal, status }) => ({
			startLoop: async (prompt, limit, condition) => {
				if (deps.loop.state()) {
					return { ok: false, error: "loop_active", message: "Loop mode is already active; stop it first" };
				}
				const outcome = await approve(
					"loop_start",
					"Automation: start loop?",
					`Repeat this prompt for ${describeLoopLimit(limit)}${condition ? `, continuing ${describeLoopCondition(condition)}` : ""}:\n\n${prompt}${condition ? `\n\nThe condition runs this shell command after every turn:\n${condition.command}` : ""}`,
					session.sessionManager.getSessionId(),
				);
				if (outcome !== "ok") return refusal(outcome);
				if (deps.loop.state()) {
					return { ok: false, error: "loop_active", message: "Loop mode was enabled meanwhile" };
				}
				await deps.loop.start(prompt, limit, condition);
				return { ok: true, value: status() };
			},
			stopLoop: () => {
				deps.loop.stop();
				return status();
			},
			setGoal: async objective => {
				const current = session.getGoalModeState();
				if (!current?.enabled && current?.goal.status === "paused") {
					return { ok: false, error: "invalid_operation", message: "A goal is paused; resume or clear it first" };
				}
				const outcome = await approve(
					"goal_set",
					current?.enabled ? "Automation: replace goal?" : "Automation: set goal?",
					`Work toward this goal until it completes:\n\n${objective}`,
					session.sessionManager.getSessionId(),
				);
				if (outcome !== "ok") return refusal(outcome);
				// Like the TUI: an active goal is replaced; one paused while the confirmation was open is not.
				const now = session.getGoalModeState();
				if (!now?.enabled && now?.goal.status === "paused") {
					return {
						ok: false,
						error: "invalid_operation",
						message: "A goal was paused meanwhile; resume or clear it first",
					};
				}
				try {
					await goal.handle({ op: now?.enabled ? "replace" : "create", objective });
				} catch (error) {
					return goalError(error);
				}
				return { ok: true, value: status() };
			},
			pauseGoal: async () => {
				if (!session.getGoalModeState()?.enabled) {
					return { ok: false, error: "not_found", message: "No active goal to pause" };
				}
				try {
					await goal.handle({ op: "pause" });
				} catch (error) {
					return goalError(error);
				}
				return { ok: true, value: status() };
			},
			resumeGoal: async () => {
				const paused = session.getGoalModeState();
				if (paused?.enabled || paused?.goal.status !== "paused") {
					return { ok: false, error: "not_found", message: "No paused goal to resume" };
				}
				const outcome = await approve(
					"goal_resume",
					"Automation: resume goal?",
					`Resume work toward this goal:\n\n${paused.goal.objective ?? ""}`,
					session.sessionManager.getSessionId(),
				);
				if (outcome !== "ok") return refusal(outcome);
				if (session.getGoalModeState()?.goal.status !== "paused") {
					return { ok: false, error: "not_found", message: "The goal is no longer paused" };
				}
				try {
					await goal.handle({ op: "resume" });
				} catch (error) {
					return goalError(error);
				}
				return { ok: true, value: status() };
			},
			clearGoal: async () => {
				if (!session.getGoalModeState()) return { ok: false, error: "not_found", message: "No goal to clear" };
				try {
					await goal.handle({ op: "drop" });
				} catch (error) {
					return goalError(error);
				}
				return { ok: true, value: status() };
			},
		}),
		onPublished: endpoint => deps.onPublished?.(endpoint),
		onUnavailable: error =>
			deps.warn(`Automation endpoint unavailable: ${error instanceof Error ? error.message : String(error)}`),
	});
}
