/**
 * Shared record types for durable agents ("bots"). Owned by the store slice; other slices import these.
 */
export type BotId = string;

export type BotState = "idle" | "running" | "waiting_approval" | "paused" | "failed";

/** `full`: runs never stop to ask the owner (auto-review); `supervised`: decisions go to the inbox. */
export type BotAutonomy = "full" | "supervised";

/** `frugal`: spend the minimum the task needs (the default); `standard`: no such instruction. */
export type BotPolicy = "frugal" | "standard";

/** Who decided an approval a fully autonomous bot answered itself (no inbox item). */
export const AUTO_REVIEW = "auto-review";

/** A bot's autonomy; records written before the field existed are `full`. */
export function botAutonomy(bot: Pick<BotRecord, "autonomy">): BotAutonomy {
	return bot.autonomy ?? "full";
}

export interface BotRecord {
	id: BotId;
	/** Unique per user, `[a-z0-9-]{1,40}`. */
	name: string;
	/** Instructions, at most 8 KiB. */
	role: string;
	/** The agent's workspace (worktree path). */
	cwd: string;
	/** Source repo the worktree came from. */
	repo?: string;
	model?: string;
	thinking?: string;
	/** `undefined` = omp defaults. */
	toolAllowlist?: string[];
	/** Linked budget envelope (src/budget). */
	workflowId?: string;
	/** Current session; updated on /new. */
	sessionFile?: string;
	/** Skills the bot must read (`skill://<name>`) before working; the panel warns while one is unread. */
	skills?: string[];
	/** Spec files (paths) the bot works on, shown in the panel with their status and cards. */
	specs?: string[];
	/** The envelope bot-create (or the cap migration) created for this bot; `bot-rm` closes only this one. */
	ownedEnvelope?: string;
	/** Spending policy; absent: `frugal`. */
	policy?: BotPolicy;
	/** `fresh` (default): a new task starts a new session; `reuse` resumes `sessionFile`. */
	session?: "fresh" | "reuse";
	/** Continuations per run while todos stay open (D26); absent: 3. */
	maxContinue?: number;
	/** Final text of the previous run (bounded), carried into the next fresh session. */
	lastSummary?: string;
	/** Absent on records that predate it: `full`. */
	autonomy?: BotAutonomy;
	state: BotState;
	/** Why the bot is paused, when the supervisor paused it (budget stop). */
	pausedReason?: string;
	createdAt: number;
	updatedAt: number;
	revision: number;
}

export interface WakeRecord {
	id: string;
	botId: BotId;
	dueAt: number;
	source: { kind: "routine" | "schedule" | "loop" | "goal" | "trigger" | "message" | "manual"; ref?: string };
	prompt: string;
	/** Also the endpoint idempotency key. */
	requestId: string;
	status: "pending" | "delivering" | "delivered" | "missed" | "cancelled" | "failed";
	attempts: number;
	lastError?: string;
}

export type TriggerSpec =
	| { kind: "file"; path: string }
	| { kind: "git_push"; repo: string; branch?: string }
	| { kind: "webhook"; name: string }
	| { kind: "message"; from?: string };

export interface RoutineRecord {
	id: string;
	botId: BotId;
	name: string;
	schedule:
		| { kind: "interval"; everyMs: number }
		| { kind: "cron"; expr: string }
		| { kind: "trigger"; trigger: TriggerSpec };
	prompt: string;
	goal?: boolean;
	allowedEffects: string[];
	perRunBudget?: number;
	catchUp: "run_once" | "skip" | "run_all";
	catchUpMax?: number;
	enabled: boolean;
	approvedAt?: number;
	approvalId?: string;
	/** Who approved a routine created without an inbox item: `owner` (CLI) or `auto-review` (a bot). */
	approvedBy?: string;
}

export interface InboxItem {
	id: string;
	botId: BotId;
	kind: string;
	title: string;
	/** At most 4000 chars. */
	effect: string;
	createdAt: number;
	expiresAt: number;
	status: "pending" | "approved" | "denied" | "timeout";
	decidedAt?: number;
	decidedBy?: string;
}

export type BotEventType =
	| "wake_due"
	| "wake_delivered"
	| "wake_missed"
	| "wake_cancelled"
	| "envelope_closed"
	| "wake_retimed"
	| "run_start"
	| "run_end"
	| "session_file"
	| "approval_open"
	| "approval_end"
	| "memory_write"
	| "artifact"
	| "handoff_in"
	| "handoff_out"
	| "takeover"
	| "handback"
	| "budget_pause"
	| "budget_stop"
	| "todo_steer"
	| "continue"
	| "run_baseline"
	| "supervisor_start"
	| "interrupted";

export interface BotEvent {
	ts: number;
	botId: BotId;
	type: BotEventType;
	data: Record<string, unknown>;
	/** Position in its journal and the journal's session id (the bot id for supervisor events). */
	seq?: number;
	sessionId?: string;
	/** Correlation ids of a session event (e.g. `toolCallId`, `subagentId`). */
	ids?: Record<string, unknown>;
}

/** `omp automation` bot-action plug-in entry; each slice exports `actions: Record<string, BotAction>`. */
export type BotFlags = Record<string, string | boolean | undefined>;
export interface BotAction {
	summary: string;
	run(args: string[], flags: BotFlags): Promise<number>;
}
