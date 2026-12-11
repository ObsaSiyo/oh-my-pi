/**
 * Workflow-envelope admission (B2) layered over a session tree's {@link CostGate}.
 *
 * {@link WorkflowGate} delegates the session cap (`session.maxCost`) to the wrapped gate. While the
 * session carries a workflow link, every chargeable request additionally reserves an estimate (prompt plus a bounded output
 * allowance, {@link requestReservation}) against the workflow's envelope in its {@link BudgetLedger} before it is sent, and settles that
 * reservation with the provider-measured usage once the response finishes. Without a link the gate
 * behaves exactly like the wrapped one.
 */
import type { AssistantMessageEventStream, Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import {
	CostCapError,
	type CostCapRefusal,
	type CostGateApi,
	type CostWarningInfo,
	type MeasuredUsage,
	type RequestAdmission,
	type RequestContext,
	type RequestOptions,
} from "../session/cost-gate";
import { isAdmissionOpen } from "./decisions";
import { type BudgetUnit, budgetsDir, readEnvelope } from "./envelope-store";
import { emitBudgetEvent } from "./events";
import { BudgetLedger } from "./ledger";

/** Name every workflow-envelope refusal carries. */
export const WORKFLOW_ENVELOPE_GATE = "workflow-envelope";

/** Default share of an envelope's ceiling kept back for verification and reporting. */
export const DEFAULT_WORKFLOW_HEADROOM = 0.05;

/** Prompt tokens one image may cost; providers bill images by size, capped well below this. */
const IMAGE_TOKEN_BOUND = 8_000;

/** Revision races retried before a reservation is refused. */
const MAX_REVISION_RETRIES = 3;

/** Amount reserved for one operation, per envelope unit; a missing unit has no reliable amount. */
export interface UpperBound {
	readonly usd?: number;
	readonly tokens?: number;
}

export type ReserveResult =
	| { admitted: true; linked: false }
	| { admitted: true; linked: true; workflowId: string; operationId: string; amount: number }
	| { admitted: false; gate: typeof WORKFLOW_ENVELOPE_GATE; reason: string; reserved: number; ceiling: number };

export interface WorkflowGateOptions {
	/** The session's current workflow link; `undefined` while unlinked. Read per reservation. */
	workflowId: () => string | undefined;
	/** Directory holding envelopes and ledgers; defaults to {@link budgetsDir}. */
	dir?: string;
	/** Share of the ceiling ordinary operations may not take; defaults to {@link DEFAULT_WORKFLOW_HEADROOM}. */
	headroom?: number;
}

/** Per-workflow admission chains: one reservation at a time per envelope in this process. */
const admissionLocks = new Map<string, Promise<unknown>>();

async function withWorkflowLock<T>(workflowId: string, run: () => Promise<T>): Promise<T> {
	const previous = admissionLocks.get(workflowId) ?? Promise.resolve();
	const current = previous.then(run, run);
	const tail = current.then(
		() => {},
		() => {},
	);
	admissionLocks.set(workflowId, tail);
	try {
		return await current;
	} finally {
		if (admissionLocks.get(workflowId) === tail) admissionLocks.delete(workflowId);
	}
}

/** Whether `model` carries a token-rate card that prices a request (free/included count as known zero). */
function hasKnownPrice(model: Model): boolean {
	const { input, output, cacheRead, cacheWrite } = model.cost;
	if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) return true;
	return model.pricingStatus === "free" || model.pricingStatus === "included";
}

/**
 * Output tokens one request is reserved for when it does not ask for fewer. A reservation is an
 * estimate, not a provider ceiling: the provider may produce more (up to the model's max output), and
 * settlement records any overrun in full against the envelope.
 */
export const WORKFLOW_OUTPUT_ALLOWANCE = 8_192;

/**
 * Amount reserved for one request: prompt tokens at the input rate plus an output allowance (the
 * request's max output capped at {@link WORKFLOW_OUTPUT_ALLOWANCE}) at the output rate. A missing max
 * output or price leaves that unit without an amount.
 */
export function requestReservation(model: Model, context: RequestContext, options?: RequestOptions): UpperBound {
	const maxOutput = options?.maxTokens ?? model.maxTokens ?? undefined;
	if (maxOutput === undefined || !(maxOutput > 0)) return {};
	const allowance = Math.min(maxOutput, WORKFLOW_OUTPUT_ALLOWANCE);
	// Conservative prompt-token count over what the provider receives (system prompt, messages and each
	// tool's name, description and parameter schema): one token per three serialized characters, with
	// each image's encoded bytes replaced by a fixed per-image bound. Tool objects in a live session hold
	// references to the session itself; serializing them would count megabytes that are never sent.
	const ctx = context as { systemPrompt?: unknown; messages?: unknown; tools?: unknown };
	const wireTool = (tool: unknown): unknown => {
		if (typeof tool !== "object" || tool === null) return tool;
		const { name, description, parameters } = tool as { name?: unknown; description?: unknown; parameters?: unknown };
		return { name, description, parameters };
	};
	const sent = {
		systemPrompt: ctx.systemPrompt,
		messages: ctx.messages,
		tools: Array.isArray(ctx.tools) ? ctx.tools.map(wireTool) : undefined,
	};
	// Messages can still hold cyclic objects; each object is counted once.
	let images = 0;
	const seen = new WeakSet<object>();
	let text: string;
	try {
		text = JSON.stringify(sent, (key, value) => {
			if (key === "data" && typeof value === "string") {
				images++;
				return "";
			}
			if (typeof value === "object" && value !== null) {
				if (seen.has(value)) return undefined;
				seen.add(value);
			}
			return value;
		});
	} catch {
		// Unserializable context (e.g. a BigInt): no amount, so the hard policy refuses with a budget reason.
		return {};
	}
	const prompt = Math.ceil(text.length / 3) + images * IMAGE_TOKEN_BOUND;
	const tokens = prompt + allowance;
	if (!hasKnownPrice(model)) return { tokens };
	const inputRate = Math.max(model.cost.input, model.cost.cacheWrite);
	return { tokens, usd: (prompt * inputRate + allowance * model.cost.output) / 1_000_000 };
}

/** The amount `bound` holds in `unit`; `undefined` when it has none. */
export function boundFor(unit: BudgetUnit, bound: UpperBound): number | undefined {
	const value = unit === "usd" ? bound.usd : bound.tokens;
	return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A refused {@link ReserveResult} as the {@link CostCapRefusal} callers report. */
export function reserveRefusal(result: Extract<ReserveResult, { admitted: false }>): CostCapRefusal {
	return { spent: result.reserved, cap: result.ceiling, gate: result.gate, message: result.reason };
}

/** A session tree's cost gate plus the workflow envelope of the session's workflow link. */
export class WorkflowGate implements CostGateApi {
	readonly #inner: CostGateApi;
	readonly #workflowId: () => string | undefined;
	readonly #dir: string;
	readonly #headroom: number;

	constructor(inner: CostGateApi, options: WorkflowGateOptions) {
		this.#inner = inner;
		this.#workflowId = options.workflowId;
		this.#dir = options.dir ?? budgetsDir();
		const headroom = options.headroom ?? DEFAULT_WORKFLOW_HEADROOM;
		if (!(headroom >= 0 && headroom < 1)) throw new Error(`Invalid workflow headroom: ${headroom}`);
		this.#headroom = headroom;
	}

	get spent(): number {
		return this.#inner.spent;
	}

	get capped(): boolean {
		return this.#inner.capped;
	}

	onCapChange(onChange: () => void): () => void {
		return this.#inner.onCapChange(onChange);
	}

	onWarning(onWarning: (info: CostWarningInfo) => void): () => void {
		return this.#inner.onWarning(onWarning);
	}

	check(): CostCapRefusal | undefined {
		return this.#inner.check();
	}

	admit(): void {
		this.#inner.admit();
	}

	record(cost: number): void {
		this.#inner.record(cost);
	}

	meter(stream: AssistantMessageEventStream): AssistantMessageEventStream {
		return this.#inner.meter(stream);
	}

	/**
	 * Reserves `bound` against the linked workflow's envelope. Admission is atomic per envelope:
	 * an in-process lock per workflow, and the envelope revision re-read before the ledger append
	 * (a revision changed by another process retries the admission against the new envelope).
	 */
	/** Live calls admitted by this gate (B8 `maxLiveCalls`). */
	#liveCalls = 0;

	async reserve(operationId: string, bound: UpperBound): Promise<ReserveResult> {
		const workflowId = this.#workflowId();
		if (workflowId === undefined) return { admitted: true, linked: false };
		const ledger = new BudgetLedger(workflowId, this.#dir);
		return withWorkflowLock(workflowId, async () => {
			const refuse = (reason: string, reserved = 0, ceiling = 0): ReserveResult => {
				const message = `Budget gate ${WORKFLOW_ENVELOPE_GATE} refused the request for workflow ${workflowId}: ${reason}`;
				emitBudgetEvent({
					kind: "budget_refused",
					workflowId,
					operationId,
					gate: WORKFLOW_ENVELOPE_GATE,
					reason: message,
				});
				return { admitted: false, gate: WORKFLOW_ENVELOPE_GATE, reason: message, reserved, ceiling };
			};
			for (let attempt = 0; attempt < MAX_REVISION_RETRIES; attempt++) {
				const read = await readEnvelope(workflowId, this.#dir);
				if (read.state === "unknown")
					return refuse(`budget is unknown (${read.reason}); a budget decision is required.`);
				if (!isAdmissionOpen(read)) return refuse(`budget is ${read.envelope.status}.`);
				const envelope = read.envelope;
				// B8: live calls allowed per gate (a bot child's session run); refused before any reservation.
				if (envelope.maxLiveCalls !== undefined && this.#liveCalls >= envelope.maxLiveCalls)
					return refuse(`the ${envelope.maxLiveCalls} live model call${envelope.maxLiveCalls === 1 ? "" : "s"} this budget allows per run are used.`);
				const amount = boundFor(envelope.unit, bound);
				if (amount === undefined) {
					return refuse(
						`no reliable upper bound in ${envelope.unit} (unknown model price or max output); a budget decision is required.`,
					);
				}
				const balance = await ledger.balance(envelope.ceiling);
				const committed = envelope.ceiling - balance.remaining;
				const admissible = balance.remaining - envelope.ceiling * this.#headroom;
				if (amount > admissible) {
					return refuse(
						`reserving ${amount} ${envelope.unit} exceeds the admissible ${Math.max(0, admissible)} of ${envelope.ceiling} (headroom ${this.#headroom * 100}% kept back).`,
						committed,
						envelope.ceiling,
					);
				}
				const recheck = await readEnvelope(workflowId, this.#dir);
				if (recheck.state !== "known" || recheck.envelope.revision !== envelope.revision) continue;
				await ledger.append({
					kind: "reserve",
					operationId,
					amount,
					at: new Date().toISOString(),
					revision: envelope.revision,
				});
				emitBudgetEvent({
					kind: "budget_reserve",
					workflowId,
					operationId,
					amount,
					revision: envelope.revision,
				});
				this.#liveCalls++;
				return { admitted: true, linked: true, workflowId, operationId, amount };
			}
			return refuse("the budget envelope kept changing during admission.");
		});
	}

	/** Settles `operationId` with provider-measured usage; `undefined` usage settles it as unknown. */
	async settle(workflowId: string, operationId: string, usage: MeasuredUsage | undefined): Promise<void> {
		const ledger = new BudgetLedger(workflowId, this.#dir);
		const read = await readEnvelope(workflowId, this.#dir);
		const unit: BudgetUnit = read.state === "known" ? read.envelope.unit : "usd";
		const reserved = (await ledger.entries()).find(
			entry => entry.kind === "reserve" && entry.operationId === operationId,
		);
		const reservedAmount = reserved?.kind === "reserve" ? reserved.amount : 0;
		const amount = usage === undefined ? 0 : unit === "usd" ? usage.usd : usage.tokens;
		await ledger.append({
			kind: "settle",
			operationId,
			amount,
			provenance: usage === undefined ? "unknown" : "provider-measured",
			at: new Date().toISOString(),
			overrun: Math.max(0, amount - reservedAmount),
		});
		emitBudgetEvent({
			kind: "budget_settle",
			workflowId,
			operationId,
			amount,
			reason: usage === undefined ? "unknown" : "provider-measured",
		});
	}

	/** Reserves the request's {@link requestReservation}; throws {@link CostCapError} naming the gate when refused. */
	async admitRequest(
		model: Model,
		context: RequestContext,
		options?: RequestOptions,
	): Promise<RequestAdmission | undefined> {
		if (this.#workflowId() === undefined) return undefined;
		const result = await this.reserve(crypto.randomUUID(), requestReservation(model, context, options));
		if (!result.admitted) throw new CostCapError(reserveRefusal(result));
		if (!result.linked) return undefined;
		const { workflowId, operationId } = result;
		return {
			settle: usage => {
				this.settle(workflowId, operationId, usage).catch(error =>
					logger.warn("workflow budget settle failed", { workflowId, operationId, error: String(error) }),
				);
			},
		};
	}
}
