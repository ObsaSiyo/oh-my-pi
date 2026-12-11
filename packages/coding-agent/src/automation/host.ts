/**
 * Host side of the local automation endpoint, shared by interactive and RPC mode.
 *
 * Owns the observation journal, the approvals registry, the observation modules and the
 * confirmation policy: an `automation_request` handler decides first (the first `deny`
 * refuses, an `allow` skips the prompt), otherwise the host's own confirmation is shown.
 * Every decision is recorded in approvals. Mode-specific controls (loop, goal) and the way a
 * prompt is sent come from the host.
 */
import { type AdmissionRefusal, evaluateAdmission, reportAdmissionRefusal } from "../budget/admission";
import type { LoopLimitRuntime } from "../modes/view-model/status-line/loop";
import type { AgentSession } from "../session/agent-session";
import { resolveScheduleWhen } from "../session/scheduled-prompts";
import {
	type AutomationEndpointOptions,
	type AutomationEndpointPublication,
	type AutomationErrorCode,
	type AutomationHostController,
	type AutomationLoopState,
	type AutomationQueueMode,
	type AutomationStatus,
	type ObservationOpSpec,
	publishAutomationEndpoint,
} from "./local-endpoint";
import { ObservationJournal, type ObservationJournalOptions } from "./observation";
import type { ApprovalOutcome, InterruptOutcome, ObservationContext, ObservationModule } from "./observe-context";
import { ApprovalRegistry, createControlObservation, type DialogOutcome } from "./observe-control";
import { createBudgetObservation } from "./observe-budget";
import { createJobsTodosObservation } from "./observe-jobs-todos";
import { createRunsObservation } from "./observe-runs";
import { createSubagentsObservation } from "./observe-subagents";
import { createTraceLogsObservation } from "./observe-trace-logs";

/** How long a host confirmation stays open before it counts as a timeout. */
const CONFIRM_TIMEOUT_MS = 120_000;

/** What a host gives the shared endpoint: its session, its prompt, its own controls. */
export interface AutomationHostAdapter {
	/** Id of the session the host currently shows. */
	sessionId(): string;
	session(): AgentSession;
	/** Stop the current run the way the host's own interrupt does. */
	interrupt(): Promise<InterruptOutcome>;
	/** Show a yes/no confirmation to the person at the host; resolve false when declined or aborted. */
	confirm(title: string, message: string, signal: AbortSignal): Promise<boolean>;
	isShuttingDown(): boolean;
	/** The host's `/loop` state for `status`; `null` when off. */
	loop(): AutomationLoopState | null;
	/**
	 * Send an approved prompt the way the composer does: queued as a follow-up while a turn runs,
	 * otherwise a new turn. Resolves with the admission the session gave it; rejects when refused.
	 */
	sendPrompt(prompt: string, mode?: AutomationQueueMode): Promise<"queued" | "started">;
	/** Called after an approved schedule was added. */
	onScheduled?(id: number): void;
	/** Loop and goal controls; they use {@link AutomationHostKit.approve} before acting. */
	controls(
		kit: AutomationHostKit,
	): Pick<AutomationHostController, "startLoop" | "stopLoop" | "setGoal" | "pauseGoal" | "resumeGoal" | "clearGoal">;
	/** The endpoint is published at `endpoint`. */
	onPublished(endpoint: string): void;
	/** Publishing failed; the host is already stopped. */
	onUnavailable(error: unknown): void;
	/** Override the discovery directory (tests). */
	endpointOptions?: AutomationEndpointOptions;
	/** Journal options (tests: `{ dir: null }`). */
	journalOptions?: ObservationJournalOptions;
}

/** Helpers the host's own controls use. */
export interface AutomationHostKit {
	/** Ask (policy first, then the host) and record the outcome; one confirmation at a time. */
	approve(kind: string, title: string, message: string, sessionId: string): Promise<HostApprovalOutcome>;
	refusal(outcome: Exclude<HostApprovalOutcome, "ok">): { ok: false; error: AutomationErrorCode; message: string };
	status(): AutomationStatus;
}

/** An approval outcome, or the budget refusal that kept the dialog from opening. */
export type HostApprovalOutcome = ApprovalOutcome | AdmissionRefusal;

/** Ops that start future model turns; each passes budget admission before its dialog. */
const TURN_STARTING_OPS: Record<string, true> = {
	queue_prompt: true,
	loop_start: true,
	schedule_add: true,
	goal_set: true,
	goal_resume: true,
};

/** Why a loop ended, as journalled in the `loop` event. */
export type LoopEndReason =
	| "stopped"
	| "limit"
	| "condition"
	| "condition_error"
	| "session_switched"
	| "failed"
	| "budget"
	| "shutdown";

/** One `/loop` (or RPC `loop_start`) state change, journalled as a `loop` event. */
export type LoopChange =
	| { state: "started" | "paused" | "resumed"; limit?: LoopLimitRuntime | null }
	| { state: "ended"; reason: LoopEndReason; message?: string; limit?: LoopLimitRuntime | null };

export interface AutomationHost {
	readonly approvals: ApprovalRegistry;
	readonly controller: AutomationHostController;
	/** Record one extension/tool dialog in approvals while it is open; returns its resolver. */
	observeDialog(kind: string, title: string, effect: string): (state: DialogOutcome) => void;
	/** Journal a loop state change from the host's loop. */
	loopChanged(change: LoopChange): void;
	/** Withdraw the endpoint and detach every feed. */
	stop(): void;
}

/** Start the observation feeds and publish the endpoint for one host. */
export function startAutomationHost(adapter: AutomationHostAdapter): AutomationHost {
	let publication: AutomationEndpointPublication | undefined;
	let disposed = false;
	let approvalPending = false;
	// Stopping withdraws an open confirmation; its late answer is stale.
	const stopped = new AbortController();
	const journal = new ObservationJournal(adapter.sessionId(), adapter.journalOptions);
	const approvals = new ApprovalRegistry(journal);
	// One AgentSession serves `/new` and resume; journal under whichever id the host shows now.
	const followSession = (): void => journal.switchSession(adapter.sessionId());
	const observationContext: ObservationContext = {
		journal,
		session: () => adapter.session(),
		sessionId: () => adapter.sessionId(),
		approve: (kind, title, message) => approve(kind, title, message, adapter.sessionId()),
		interrupt: () => adapter.interrupt(),
	};
	const runs = createRunsObservation(observationContext);
	const modules: ObservationModule[] = [
		runs,
		createSubagentsObservation(observationContext),
		createJobsTodosObservation(observationContext),
		createControlObservation(observationContext, approvals),
		createTraceLogsObservation(observationContext),
		createBudgetObservation(observationContext, approvals),
	];
	const observe: Record<string, ObservationOpSpec> = {};
	for (const module of modules) {
		for (const [name, spec] of Object.entries(module.ops)) {
			observe[name] = {
				...spec,
				handler: args => {
					followSession();
					return spec.handler(args);
				},
			};
		}
	}
	const detachFeeds = [adapter.session().subscribe(followSession), ...modules.map(module => module.attach())];
	const status = (): AutomationStatus => {
		followSession();
		const session = adapter.session();
		return {
			pid: process.pid,
			sessionId: adapter.sessionId(),
			loop: adapter.loop(),
			scheduled: session.scheduledPrompts.prompts.map(({ id, text, dueAt }) => ({ id, text, dueAt })),
			goal: session.getGoalModeState()?.goal ?? null,
			sequence: journal.sequence,
			observation: Object.assign({}, ...modules.map(module => module.status?.() ?? {})),
		};
	};
	// Approval is one confirmation at a time, recorded by id; the session must still be the one the request named.
	const approve = async (
		kind: string,
		title: string,
		message: string,
		sessionId: string,
	): Promise<ApprovalOutcome> => {
		if (approvalPending) return "busy";
		// Claimed before the policy await so a concurrent request cannot slip past it.
		approvalPending = true;
		try {
			// An extension policy may decide first: the first `deny` refuses, an `allow` skips the prompt.
			const policy = await adapter.session().extensionRunner?.emitAutomationRequest({
				type: "automation_request",
				op: kind,
				sessionId,
				effect: message,
			});
			if (policy?.decision === "deny" || policy?.decision === "allow") {
				const approvalId = approvals.open(kind, title, message, 0);
				const allowed = policy.decision === "allow" && adapter.sessionId() === sessionId;
				approvals.resolve(approvalId, allowed ? "approved" : policy.decision === "deny" ? "denied" : "stale");
				return allowed ? "ok" : policy.decision === "deny" ? "denied" : "stale";
			}
			const timeout = AbortSignal.timeout(CONFIRM_TIMEOUT_MS);
			const signal = AbortSignal.any([timeout, stopped.signal]);
			const approvalId = approvals.open(kind, title, message, CONFIRM_TIMEOUT_MS);
			let confirmed = false;
			try {
				confirmed = await adapter.confirm(title, message, signal);
			} catch {
				confirmed = false;
			}
			if (disposed || adapter.sessionId() !== sessionId || adapter.isShuttingDown()) {
				approvals.resolve(approvalId, "stale");
				return "stale";
			}
			approvals.resolve(approvalId, confirmed ? "approved" : timeout.aborted ? "timeout" : "denied");
			return confirmed ? "ok" : "denied";
		} finally {
			approvalPending = false;
		}
	};
	// Ops that start future model turns pass budget admission before any dialog opens.
	const admitThenApprove = async (
		kind: string,
		title: string,
		message: string,
		sessionId: string,
	): Promise<HostApprovalOutcome> => {
		if (TURN_STARTING_OPS[kind]) {
			const session = adapter.session();
			const goal =
				kind === "goal_set" ? null : kind === "goal_resume" ? session.getGoalModeState()?.goal : undefined;
			const context = session.admissionContext({ goal });
			const admission = await evaluateAdmission(context);
			if (!admission.ok) {
				reportAdmissionRefusal(admission, context.workflowId);
				return admission;
			}
		}
		return approve(kind, title, message, sessionId);
	};
	const refusal = (
		outcome: Exclude<HostApprovalOutcome, "ok">,
	): { ok: false; error: AutomationErrorCode; message: string } =>
		typeof outcome === "object"
			? ({ ok: false, error: "budget_exhausted", message: outcome.reason } as const)
			: outcome === "busy"
				? ({ ok: false, error: "busy", message: "Another automation request is awaiting confirmation" } as const)
				: outcome === "stale"
					? ({
							ok: false,
							error: "stale_session",
							message: "The session changed while awaiting confirmation",
						} as const)
					: ({ ok: false, error: "denied", message: "Declined at the host terminal" } as const);
	const controller: AutomationHostController = {
		sessionId: () => adapter.sessionId(),
		status,
		observe,
		...adapter.controls({ approve: admitThenApprove, refusal, status }),
		addSchedule: async (prompt, when) => {
			const session = adapter.session();
			const resolved = await resolveScheduleWhen(when, Date.now(), () =>
				session.resolveRateLimitResetAt(AbortSignal.timeout(5_000)),
			);
			if ("message" in resolved) return { ok: false, error: "invalid_argument", message: resolved.message };
			const outcome = await admitThenApprove(
				"schedule_add",
				"Automation: schedule prompt?",
				`Send this prompt at ${new Date(resolved.dueAt).toLocaleString()}:\n\n${prompt}`,
				adapter.sessionId(),
			);
			if (outcome !== "ok") return refusal(outcome);
			const added = adapter.session().scheduledPrompts.add(prompt, resolved.dueAt);
			adapter.onScheduled?.(added.id);
			return { ok: true, value: { id: added.id, text: added.text, dueAt: added.dueAt } };
		},
		cancelSchedule: id => adapter.session().scheduledPrompts.cancel(id),
		queuePrompt: async (prompt, mode = "followUp") => {
			const outcome = await admitThenApprove(
				"queue_prompt",
				"Automation: send prompt?",
				mode === "steer"
					? `Steer the running turn with this prompt:\n\n${prompt}`
					: `Send this prompt:\n\n${prompt}`,
				adapter.sessionId(),
			);
			if (outcome !== "ok") return refusal(outcome);
			// The session decides the admission when it takes the prompt; a turn that started
			// meanwhile queues it instead of refusing it as busy.
			const afterSequence = journal.sequence;
			let admission: "queued" | "started";
			try {
				admission = await adapter.sendPrompt(prompt, mode);
			} catch (error) {
				return { ok: false, error: "unavailable", message: error instanceof Error ? error.message : String(error) };
			}
			if (admission === "queued") return { ok: true, value: { admission: "queued", afterSequence } };
			// A started prompt opens its run at once; hand back that run's id for correlation.
			let runId: string | undefined;
			for (let cursor = afterSequence; !runId;) {
				const page = await journal.events(cursor, 50, 2_000);
				if (page.kind !== "events" || page.events.length === 0) break;
				runId = page.events.find(event => event.type === "run_start")?.ids?.runId;
				cursor = page.events[page.events.length - 1]!.sequence;
			}
			return { ok: true, value: { admission: "started", afterSequence, runId: runId ?? runs.currentRunId() } };
		},
		removeQueued: (prompt, queue) => adapter.session().removeQueuedMessage(prompt, queue),
	};
	void publishAutomationEndpoint(controller, adapter.endpointOptions).then(
		published => {
			if (disposed) {
				void published.close();
				return;
			}
			publication = published;
			adapter.onPublished(published.endpoint);
		},
		(error: unknown) => {
			stop();
			adapter.onUnavailable(error);
		},
	);
	const stop = (): void => {
		if (disposed) return;
		disposed = true;
		stopped.abort();
		for (const detach of detachFeeds) detach();
		journal.close();
		void publication?.close();
		publication = undefined;
	};
	return {
		approvals,
		controller,
		observeDialog: (kind, title, effect) => {
			const approvalId = approvals.open(kind, title, effect, 0);
			return state => approvals.resolve(approvalId, state);
		},
		loopChanged: change => {
			const { limit, ...rest } = change;
			journal.emit("loop", {
				...rest,
				...(limit?.kind === "iterations" ? { remaining: limit.remaining } : {}),
				...(limit?.kind === "duration" ? { deadlineMs: limit.deadlineMs } : {}),
			});
		},
		stop,
	};
}
