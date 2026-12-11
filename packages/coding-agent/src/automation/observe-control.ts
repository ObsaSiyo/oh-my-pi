/**
 * Control observation: host approvals plus the reduce-only cancels (`abort`, `cancel_subagent`).
 * Cancels go through the same core paths RPC uses; every stop is recorded as a `cancel` event.
 * A durable bot's persisted inbox items join the same approvals list as kind `bot:<kind>`.
 */
import { cancelAgentRegistration } from "../async/job-control";
import { decide, type InboxOptions, listInbox } from "../durable/inbox";
import type { BotId, InboxItem } from "../durable/types";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import { AGENT_KILL_LABEL } from "../session/messages";
import type { ObservationContext, ObservationModule } from "./observe-context";
import { bounded, type ObservationJournal } from "./observation";

export type ApprovalState = "pending" | "approved" | "answered" | "denied" | "timeout" | "cancelled" | "stale";

/** How a dialog closed; `answered` is a select/input/editor dialog that returned a value. */
export type DialogOutcome = Exclude<ApprovalState, "pending">;

export interface ApprovalRecord {
	approvalId: string;
	kind: string;
	title: string;
	effect: string;
	createdAt: number;
	timeoutMs: number;
	state: ApprovalState;
}

/** A persisted bot inbox item in the approvals shape. */
export interface BotApprovalRecord extends ApprovalRecord {
	botId: BotId;
}

function botApproval(item: InboxItem): BotApprovalRecord {
	return {
		approvalId: item.id,
		kind: `bot:${item.kind}`,
		title: item.title,
		effect: item.effect,
		createdAt: item.createdAt,
		timeoutMs: item.expiresAt - item.createdAt,
		state: item.status,
		botId: item.botId,
	};
}

/** Persisted bot inbox items (one bot or all), oldest first, as approvals. */
export async function listBotApprovals(botId?: BotId, opts?: InboxOptions): Promise<BotApprovalRecord[]> {
	return (await listInbox(botId, opts)).map(botApproval);
}

/** Decide a bot inbox item; the inbox records the decision once (first wins) and journals it. */
export async function decideBotApproval(
	approvalId: string,
	approve: boolean,
	by: string,
	opts?: InboxOptions,
): Promise<BotApprovalRecord> {
	return botApproval(await decide(approvalId, approve, by, opts));
}

const MAX_RESOLVED_APPROVALS = 20;
const MAX_EFFECT_CHARS = 4_000;
const MAX_TITLE_CHARS = 200;

/** Approvals raised at the host: pending ones plus the most recent resolved ones. */
export class ApprovalRegistry {
	readonly #journal: ObservationJournal;
	readonly #now: () => number;
	readonly #pending = new Map<string, ApprovalRecord>();
	#resolved: ApprovalRecord[] = [];
	readonly #consumed = new Set<string>();
	#seq = 0;

	constructor(journal: ObservationJournal, now: () => number = Date.now) {
		this.#journal = journal;
		this.#now = now;
	}

	open(kind: string, title: string, effect: string, timeoutMs: number): string {
		const approvalId = `ap-${this.#now().toString(36)}-${++this.#seq}`;
		const boundedEffect = bounded(effect, MAX_EFFECT_CHARS);
		const record: ApprovalRecord = {
			approvalId,
			kind,
			title: bounded(title, MAX_TITLE_CHARS).text,
			effect: boundedEffect.text,
			createdAt: this.#now(),
			timeoutMs,
			state: "pending",
		};
		this.#pending.set(approvalId, record);
		this.#journal.emit(
			"approval_open",
			{
				kind,
				title: record.title,
				effect: record.effect,
				effectTruncated: boundedEffect.truncated,
				effectLength: boundedEffect.length,
				timeoutMs,
			},
			{ approvalId },
			{ key: `approval:${approvalId}`, state: "open" },
		);
		return approvalId;
	}

	resolve(id: string, state: DialogOutcome): void {
		const record = this.#pending.get(id);
		if (!record) return;
		this.#pending.delete(id);
		record.state = state;
		this.#resolved.push(record);
		if (this.#resolved.length > MAX_RESOLVED_APPROVALS) this.#resolved.shift();
		this.#journal.emit(
			"approval_end",
			{ kind: record.kind, state, durationMs: this.#now() - record.createdAt },
			{ approvalId: id },
			{ key: `approval:${id}`, state: "closed" },
		);
	}

	list(): ApprovalRecord[] {
		return [...this.#pending.values(), ...this.#resolved].map(record => ({ ...record }));
	}

	/**
	 * Spend an approval as proof for one decision: true only when `approvalId` resolved `approved`
	 * for `kind` and was not spent before.
	 */
	consume(approvalId: string, kind: string): boolean {
		if (this.#consumed.has(approvalId)) return false;
		const record = this.#resolved.find(r => r.approvalId === approvalId);
		if (!record || record.kind !== kind || record.state !== "approved") return false;
		this.#consumed.add(approvalId);
		return true;
	}

	/** Id of the newest approved record of `kind`, if any. */
	lastApproved(kind: string): string | undefined {
		return this.#resolved.findLast(r => r.kind === kind && r.state === "approved")?.approvalId;
	}

	pending(): ApprovalRecord[] {
		return [...this.#pending.values()].map(record => ({ ...record }));
	}
}

/**
 * `botApprovals` lists the persisted inbox items shown beside the host's own; a bot host
 * (`OMP_BOT_ID`) defaults to its bot's inbox.
 */
export function createControlObservation(
	ctx: ObservationContext,
	approvals: ApprovalRegistry,
	botApprovals: (() => Promise<BotApprovalRecord[]>) | undefined = process.env.OMP_BOT_ID
		? () => listBotApprovals(process.env.OMP_BOT_ID)
		: undefined,
): ObservationModule {
	return {
		ops: {
			approvals: {
				handler: async () => ({
					ok: true,
					value: { approvals: [...approvals.list(), ...((await botApprovals?.()) ?? [])] },
				}),
			},
			abort: {
				session: true,
				handler: async () => {
					const outcome = await ctx.interrupt();
					ctx.journal.emit("cancel", { target: "run", ...outcome, aborted: true });
					return { ok: true, value: { aborted: true, ...outcome } };
				},
			},
			cancel_subagent: {
				session: true,
				handler: async args => {
					const subagentId = args.subagentId;
					if (typeof subagentId !== "string" || subagentId.length === 0) {
						return { ok: false, error: "invalid_argument", message: "`subagentId` must be a non-empty string." };
					}
					const outcome = await cancelAgentRegistration(
						{ agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() },
						ctx.session().getAgentId(),
						subagentId,
						AGENT_KILL_LABEL,
					);
					if (outcome.status === "not_found") {
						return { ok: false, error: "not_found", message: outcome.message };
					}
					const message = bounded(outcome.message, MAX_EFFECT_CHARS);
					ctx.journal.emit("cancel", { target: "subagent", status: outcome.status, message }, { subagentId });
					return {
						ok: true,
						value: {
							subagentId,
							status: outcome.status,
							message: message.text,
							...(message.truncated ? { messageTruncated: true, messageLength: message.length } : {}),
						},
					};
				},
			},
		},
		status: () => ({ approvals: approvals.pending() }),
		attach: () => () => {},
	};
}
