/**
 * Extension hooks for omp's runtime activity: subagents, spend, provider frames, background
 * jobs, todos, the prompt queue, the scheduler and loop, model changes, agent messages, dialogs
 * and automation requests.
 *
 * Each event is emitted from the same internal source the TUI and the automation endpoint read,
 * never from a parallel path. Notification events cannot change anything. The three control
 * events (`request_admission`, `automation_request`, and `provider_frame`, which only observes)
 * document their result types below. Every emitter skips work when no extension listens.
 */
import type { TodoPhase } from "../tools/details/todo";

// ============================================================================
// Subagents
// ============================================================================

/** Identity a subagent event carries; `parentId` is `Main` for a direct child. */
export interface SubagentEventIdentity {
	subagentId: string;
	parentId: string;
	agent: string;
	/** Short task label as the Subagents panel shows it. */
	description?: string;
}

/** A subagent began running. */
export interface SubagentStartEvent extends SubagentEventIdentity {
	type: "subagent_start";
	task?: string;
	sessionFile?: string;
}

/** Throttled progress of a running subagent (at most about once a second per subagent). */
export interface SubagentProgressEvent extends SubagentEventIdentity {
	type: "subagent_progress";
	status: string;
	toolCount?: number;
	requests?: number;
	tokens?: number;
	cost?: number;
	contextPercent?: number;
	currentTool?: string;
	lastIntent?: string;
}

/** A subagent finished, failed or was aborted. */
export interface SubagentEndEvent extends SubagentEventIdentity {
	type: "subagent_end";
	status: "completed" | "failed" | "aborted" | "unknown";
	error?: string;
	tokens?: number;
	cost?: number;
	durationMs?: number;
}

// ============================================================================
// Spend
// ============================================================================

/** Session-tree spend crossed `session.warnCost`. */
export interface CostWarningEvent {
	type: "cost_warning";
	spentUsd: number;
	warnUsd: number;
	maxUsd?: number;
}

/** A model request was refused by a spend gate (session cap or an extension's `request_admission`). */
export interface CostCapRefusedEvent {
	type: "cost_cap_refused";
	gate: string;
	reason: string;
	spentUsd: number;
	maxUsd?: number;
}

/**
 * Before a model request is admitted. Return `{ block: true, reason }` to refuse it: the request
 * fails the same way a `session.maxCost` stop does, and `cost_cap_refused` reports the gate.
 */
export interface RequestAdmissionEvent {
	type: "request_admission";
	provider: string;
	model: string;
	/** Session-tree spend so far, USD. */
	spentUsd: number;
	/** `session.maxCost`, when set. */
	maxUsd?: number;
	/** What the request is for: `"main"`, `"side"`, `"advisor"`, `"advisor_summary"`, `"compaction"`, `"smolscan"`, `"title"`, `"edit_repair"`, `"magic_edit"`, `"judgment"`, `"eval"`, `"skill_description"`, `"image_question"`, `"vision_fallback"`. */
	purpose?: string;
}

export interface RequestAdmissionResult {
	block?: boolean;
	reason?: string;
	/** Name the refusal reports (defaults to the extension's path). */
	gate?: string;
}

// ============================================================================
// Provider frames
// ============================================================================

/**
 * One raw streamed response frame of a model request (SSE event or synthesized WebSocket
 * message). Keep-alives are skipped. Observation only: frames cannot be changed. Emitted only
 * while an extension listens; `data` passes credential redaction, but treat frames as sensitive.
 */
export interface ProviderFrameEvent {
	type: "provider_frame";
	/** Request trace id, shared with `/debug request` and automation `trace`. */
	requestId: number;
	provider: string;
	model: string;
	event: string | null;
	data: string;
	/** What the request is for (see {@link RequestAdmissionEvent.purpose}); non-main requests number `requestId` from their own sequence. */
	purpose?: string;
	/** Native judgment frames only: the redacted JSON request body this reply answers (native judges send no traced request, so `trace_capture` bodies never carry it). */
	request?: string;
}

// ============================================================================
// Background jobs
// ============================================================================

export interface JobEventIdentity {
	jobId: string;
	jobType: string;
	label: string;
}

export interface JobStartEvent extends JobEventIdentity {
	type: "job_start";
}

export interface JobEndEvent extends JobEventIdentity {
	type: "job_end";
	status: string;
	/** Tail of the job's output or error, at most 4000 characters. */
	output?: string;
	durationMs?: number;
}

// ============================================================================
// Todos, queue, scheduler, loop
// ============================================================================

/** The session's todo list changed (any source: the todo tool, `/todo`, auto-clear, an import). */
export interface TodosChangedEvent {
	type: "todos_changed";
	phases: TodoPhase[];
	previous: TodoPhase[];
}

/** The steering or follow-up queue changed. */
export interface QueueUpdateEvent {
	type: "queue_update";
	steering: string[];
	followUp: string[];
	liveSteered: number;
}

export interface ScheduledPromptInfo {
	id: number;
	text: string;
	dueAt: number;
}

export interface ScheduleAddedEvent extends ScheduledPromptInfo {
	type: "schedule_added";
}

/** A scheduled prompt came due and was delivered. */
export interface ScheduleDueEvent extends ScheduledPromptInfo {
	type: "schedule_due";
}

/** A scheduled prompt was cancelled or refused delivery. */
export interface ScheduleDroppedEvent extends ScheduledPromptInfo {
	type: "schedule_dropped";
	reason: string;
}

/** `/loop` submitted its prompt again. */
export interface LoopIterationEvent {
	type: "loop_iteration";
	prompt: string;
	/** Iterations submitted so far in this loop, counting this one. */
	iteration: number;
	/** Remaining iterations for a count-bounded loop. */
	remaining?: number;
}

// ============================================================================
// Model, agent messages, dialogs
// ============================================================================

export interface ModelChangedEvent {
	type: "model_changed";
	provider: string;
	model: string;
}

export interface ThinkingLevelChangedEvent {
	type: "thinking_level_changed";
	level: string;
}

/** A message between agents (IRC), delivered to or sent by this session. */
export interface IrcMessageEvent {
	type: "irc_message";
	from?: string;
	to?: string;
	text: string;
}

export type DialogKind = "confirm" | "select" | "input" | "editor" | "ask" | "form";
export type DialogState = "approved" | "answered" | "denied" | "timeout" | "cancelled";

/** An extension or tool opened a dialog at the terminal. */
export interface DialogOpenedEvent {
	type: "dialog_opened";
	dialogId: string;
	kind: DialogKind;
	title: string;
	message?: string;
}

export interface DialogClosedEvent {
	type: "dialog_closed";
	dialogId: string;
	kind: DialogKind;
	title: string;
	state: DialogState;
}

// ============================================================================
// Automation endpoint
// ============================================================================

/**
 * An `omp automation` request that would start model turns or capture traces, before the host
 * asks the person at the terminal. Return `{ decision: "deny", reason }` to refuse it or
 * `{ decision: "allow" }` to skip the dialog; with no answer (or `"ask"`) the dialog opens.
 * The first `deny` wins over any `allow`.
 */
export interface AutomationRequestEvent {
	type: "automation_request";
	op: string;
	sessionId: string;
	/** The exact effect the dialog would show. */
	effect: string;
}

export interface AutomationRequestResult {
	decision?: "allow" | "deny" | "ask";
	reason?: string;
}

/** Every hook event declared here. */
export type HookEvent =
	| SubagentStartEvent
	| SubagentProgressEvent
	| SubagentEndEvent
	| CostWarningEvent
	| CostCapRefusedEvent
	| RequestAdmissionEvent
	| ProviderFrameEvent
	| JobStartEvent
	| JobEndEvent
	| TodosChangedEvent
	| QueueUpdateEvent
	| ScheduleAddedEvent
	| ScheduleDueEvent
	| ScheduleDroppedEvent
	| LoopIterationEvent
	| ModelChangedEvent
	| ThinkingLevelChangedEvent
	| IrcMessageEvent
	| DialogOpenedEvent
	| DialogClosedEvent
	| AutomationRequestEvent;

/** Every {@link HookEvent} type; the mapped type keeps it complete at compile time. */
const HOOK_EVENT_TYPE_SET: { readonly [K in HookEvent["type"]]: true } = {
	subagent_start: true,
	subagent_progress: true,
	subagent_end: true,
	cost_warning: true,
	cost_cap_refused: true,
	request_admission: true,
	provider_frame: true,
	job_start: true,
	job_end: true,
	todos_changed: true,
	queue_update: true,
	schedule_added: true,
	schedule_due: true,
	schedule_dropped: true,
	loop_iteration: true,
	model_changed: true,
	thinking_level_changed: true,
	irc_message: true,
	dialog_opened: true,
	dialog_closed: true,
	automation_request: true,
};

/** Runtime list of every {@link HookEvent} type (RPC `set_hook_events` validates against it). */
export const HOOK_EVENT_TYPES = Object.keys(HOOK_EVENT_TYPE_SET) as readonly HookEvent["type"][];

export function isHookEventType(type: string): type is HookEvent["type"] {
	return Object.hasOwn(HOOK_EVENT_TYPE_SET, type);
}
