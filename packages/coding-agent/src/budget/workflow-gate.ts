/**
 * Workflow-envelope admission (B2) layered over a session tree's {@link CostGate}.
 *
 * {@link WorkflowGate} delegates the session cap (`session.maxCost`) to the wrapped gate. While the
 * session carries a workflow link, every chargeable request additionally reserves an estimate (prompt plus a bounded output
 * allowance, {@link requestReservation}) against the workflow's envelope in its {@link BudgetLedger} before it is sent, and settles that
 * reservation with the measured usage, stamped with the model's price identity, once the response finishes. Without a link, a gate
 * given the root session id records each operation (never refused) in the root session's cost ledger, `<config root>/costs`.
 * Every reserve and settle row carries its {@link OperationTag} (session, parent operation, channel).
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
import { BudgetLedger, type LedgerAttribution, type LedgerBalance, type LedgerEntry, type Provenance } from "./ledger";
import { costLedgerDir, historicalGap, type OperationTag, resolveOperationTag } from "./operation";
import { type PriceIdentity, priceIdentity } from "./price-identity";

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
	| { admitted: true; linked: false; costLedger?: { sessionId: string; operationId: string } }
	| { admitted: true; linked: true; workflowId: string; operationId: string; amount: number }
	| { admitted: false; gate: typeof WORKFLOW_ENVELOPE_GATE; reason: string; reserved: number; ceiling: number };

/** Ledger a reservation lives in: a workflow id, or the cost ledger of an unlinked root session. */
export type LedgerRef = string | { costSession: string };

export interface WorkflowGateOptions {
	/** The session's current workflow link; `undefined` while unlinked. Read per reservation. */
	workflowId: () => string | undefined;
	/** Root session id whose cost ledger records unlinked operations; without it unlinked requests are not recorded. */
	rootSessionId?: () => string | undefined;
	/** Directory holding envelopes and ledgers; defaults to {@link budgetsDir}. */
	dir?: string;
	/** Directory holding per-root-session cost ledgers; defaults to {@link costLedgerDir}. */
	costDir?: string;
	/** Share of the ceiling ordinary operations may not take; defaults to {@link DEFAULT_WORKFLOW_HEADROOM}. */
	headroom?: number;
}

function attribution(tag: OperationTag | undefined): LedgerAttribution {
	if (!tag) return {};
	return {
		channel: tag.channel,
		...(tag.sessionId !== undefined ? { sessionId: tag.sessionId } : {}),
		...(tag.parentOperationId !== undefined ? { parentOperationId: tag.parentOperationId } : {}),
	};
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

/** A request's estimate against the approved envelope, with what concurrent operations hold. */
export interface PreflightEstimate {
	unit: BudgetUnit;
	/** The request's own reservation; `undefined` when it has no reliable amount. */
	request: number | undefined;
	/** Open reservations of concurrent (admitted, unsettled) operations. */
	concurrent: number;
	/** Already settled (measured or estimated) spend. */
	settled: number;
	/** `request + concurrent`; `undefined` with no request amount. */
	total: number | undefined;
	ceiling: number;
	/** What may still be reserved: the ceiling less concurrent, settled and the headroom share. */
	admissible: number;
	/** Whether the request fits within {@link admissible}. */
	fits: boolean;
}

/** {@link PreflightEstimate} of `request` against `envelope` given its ledger `balance`; admission's single test. */
export function envelopePreflight(
	envelope: { unit: BudgetUnit; ceiling: number },
	request: number | undefined,
	balance: LedgerBalance,
	headroom: number,
): PreflightEstimate {
	const settled = balance.measured + balance.estimated;
	const admissible = Math.max(0, balance.remaining - envelope.ceiling * headroom);
	return {
		unit: envelope.unit,
		request,
		concurrent: balance.reserved,
		settled,
		total: request === undefined ? undefined : request + balance.reserved,
		ceiling: envelope.ceiling,
		admissible,
		fits: request !== undefined && request <= balance.remaining - envelope.ceiling * headroom,
	};
}

/** A refused {@link ReserveResult} as the {@link CostCapRefusal} callers report. */
export function reserveRefusal(result: Extract<ReserveResult, { admitted: false }>): CostCapRefusal {
	return { spent: result.reserved, cap: result.ceiling, gate: result.gate, message: result.reason };
}

/** A session tree's cost gate plus the workflow envelope of the session's workflow link. */
export class WorkflowGate implements CostGateApi {
	readonly #inner: CostGateApi;
	readonly #workflowId: () => string | undefined;
	readonly #rootSessionId: () => string | undefined;
	readonly #dir: string;
	readonly #costDir: string;
	readonly #headroom: number;
	/** Detached settles of admitted requests still writing. */
	readonly #settling = new Set<Promise<void>>();

	constructor(inner: CostGateApi, options: WorkflowGateOptions) {
		this.#inner = inner;
		this.#workflowId = options.workflowId;
		this.#rootSessionId = options.rootSessionId ?? (() => undefined);
		this.#dir = options.dir ?? budgetsDir();
		this.#costDir = options.costDir ?? costLedgerDir();
		const headroom = options.headroom ?? DEFAULT_WORKFLOW_HEADROOM;
		if (!(headroom >= 0 && headroom < 1)) throw new Error(`Invalid workflow headroom: ${headroom}`);
		this.#headroom = headroom;
	}

	#ledger(ref: LedgerRef): BudgetLedger {
		return typeof ref === "string"
			? new BudgetLedger(ref, this.#dir)
			: new BudgetLedger(ref.costSession, this.#costDir);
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
	 * Unlinked, the operation is recorded (never refused) in the root session's cost ledger.
	 */
	/** Live calls admitted by this gate (B8 `maxLiveCalls`). */
	#liveCalls = 0;

	async reserve(operationId: string, bound: UpperBound, tag?: OperationTag): Promise<ReserveResult> {
		const workflowId = this.#workflowId();
		if (workflowId === undefined) {
			const sessionId = this.#rootSessionId();
			if (sessionId === undefined) return { admitted: true, linked: false };
			await this.#ledger({ costSession: sessionId }).append({
				kind: "reserve",
				operationId,
				amount: boundFor("usd", bound) ?? 0,
				at: new Date().toISOString(),
				revision: 0,
				...attribution(tag),
			});
			return { admitted: true, linked: false, costLedger: { sessionId, operationId } };
		}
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
				const estimate = envelopePreflight(
					envelope,
					amount,
					await ledger.balance(envelope.ceiling),
					this.#headroom,
				);
				if (!estimate.fits) {
					return refuse(
						`reserving ${amount} ${envelope.unit} with ${estimate.concurrent} reserved by concurrent operations exceeds the admissible ${estimate.admissible} of ${envelope.ceiling} (headroom ${this.#headroom * 100}% kept back).`,
						estimate.concurrent + estimate.settled,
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
					...attribution(tag),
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

	/**
	 * Settles `operationId` with usage priced at `price`: a catalog-priced amount is a `catalog-estimate`;
	 * missing usage or an unpriced model settles as `unknown` (counted as unknown, never as \$0).
	 * The settle row repeats its reservation's attribution.
	 */
	async settle(
		ref: LedgerRef,
		operationId: string,
		usage: MeasuredUsage | undefined,
		price: PriceIdentity,
	): Promise<void> {
		const ledger = this.#ledger(ref);
		let unit: BudgetUnit = "usd";
		if (typeof ref === "string") {
			const read = await readEnvelope(ref, this.#dir);
			if (read.state === "known") unit = read.envelope.unit;
		}
		const reserved = (await ledger.entries()).find(
			(entry): entry is Extract<LedgerEntry, { kind: "reserve" }> =>
				entry.kind === "reserve" && entry.operationId === operationId,
		);
		const priced = usage !== undefined && (unit === "tokens" || price.known);
		const amount = !priced ? 0 : unit === "usd" ? usage.usd : usage.tokens;
		const provenance: Provenance = !priced ? "unknown" : unit === "usd" ? "catalog-estimate" : "provider-measured";
		await ledger.append({
			kind: "settle",
			operationId,
			amount,
			provenance,
			at: new Date().toISOString(),
			overrun: Math.max(0, amount - (reserved?.amount ?? 0)),
			price: price.known ? price : "unknown",
			...(usage?.partial ? { partial: true as const } : {}),
			...(usage?.report ? { tokens: usage.report } : {}),
			...(reserved?.channel
				? attribution({
						channel: reserved.channel,
						sessionId: reserved.sessionId,
						parentOperationId: reserved.parentOperationId,
					})
				: {}),
		});
		emitBudgetEvent({
			kind: "budget_settle",
			...(typeof ref === "string" ? { workflowId: ref } : { sessionId: ref.costSession }),
			operationId,
			amount,
			reason: provenance,
		});
	}

	/**
	 * The request's {@link requestReservation} plus the open reservations of concurrent operations,
	 * compared with the linked workflow's approved envelope (the comparison {@link reserve} admits by).
	 * `undefined` without a known envelope. The reactive `session.maxCost` cap is not consulted.
	 */
	async preflightEstimate(
		model: Model,
		context: RequestContext,
		options?: RequestOptions,
	): Promise<PreflightEstimate | undefined> {
		const workflowId = this.#workflowId();
		if (workflowId === undefined) return undefined;
		const read = await readEnvelope(workflowId, this.#dir);
		if (read.state !== "known") return undefined;
		const envelope = read.envelope;
		const balance = await new BudgetLedger(workflowId, this.#dir).balance(envelope.ceiling);
		return envelopePreflight(
			envelope,
			boundFor(envelope.unit, requestReservation(model, context, options)),
			balance,
			this.#headroom,
		);
	}

	/**
	 * Reserves the request's {@link requestReservation} under `tag` (an enclosing operation-channel scope
	 * wins; the session defaults to the root); throws {@link CostCapError} naming the gate when refused.
	 */
	async admitRequest(
		model: Model,
		context: RequestContext,
		options?: RequestOptions,
		tag?: Partial<OperationTag>,
	): Promise<RequestAdmission | undefined> {
		if (this.#workflowId() === undefined && this.#rootSessionId() === undefined) return undefined;
		const resolved = resolveOperationTag({ ...tag, sessionId: tag?.sessionId ?? this.#rootSessionId() });
		const result = await this.reserve(crypto.randomUUID(), requestReservation(model, context, options), resolved);
		if (!result.admitted) throw new CostCapError(reserveRefusal(result));
		const target = admissionTarget(result);
		if (!target) return undefined;
		const { ref, operationId } = target;
		const price = priceIdentity(model);
		return {
			operationId,
			settle: usage => this.#track(ref, operationId, this.settle(ref, operationId, usage, price)),
		};
	}

	/**
	 * Records an already-sent request as one operation (a zero reservation settled with `usage`) in the
	 * linked workflow's ledger or the root's cost ledger. Never admits or refuses: metering only.
	 */
	recordOperation(model: Model, usage: MeasuredUsage, tag: Partial<OperationTag>): void {
		this.recordPriced(priceIdentity(model), usage, tag);
	}

	/** {@link recordOperation} with the price identity already resolved (a worker's request). */
	recordPriced(price: PriceIdentity, usage: MeasuredUsage, tag: Partial<OperationTag>): void {
		const rootSessionId = this.#rootSessionId();
		const workflowId = this.#workflowId();
		const ref: LedgerRef | undefined =
			workflowId ?? (rootSessionId !== undefined ? { costSession: rootSessionId } : undefined);
		if (ref === undefined) return;
		const resolved = resolveOperationTag({ ...tag, sessionId: tag.sessionId ?? rootSessionId });
		const operationId = crypto.randomUUID();
		const write = async (): Promise<void> => {
			await this.#ledger(ref).append({
				kind: "reserve",
				operationId,
				amount: 0,
				at: new Date().toISOString(),
				revision: 0,
				...attribution(resolved),
			});
			await this.settle(ref, operationId, usage, price);
		};
		this.#track(ref, operationId, write());
	}

	#track(ref: LedgerRef, operationId: string, write: Promise<void>): void {
		const logged = write.catch(error =>
			logger.warn("budget settle failed", { ledger: ref, operationId, error: String(error) }),
		);
		this.#settling.add(logged);
		void logged.finally(() => this.#settling.delete(logged));
	}

	/** Resolves once every settle an admitted or recorded request started has been written. */
	async flush(): Promise<void> {
		await Promise.all(this.#settling);
	}

	/**
	 * Assistant messages of `sessionId` the root's ledgers hold no row for (sent before the first
	 * recorded operation): reported as a historical gap, never back-filled as charges.
	 */
	async historicalGap(sessionId: string, assistantTimestamps: readonly number[]): Promise<number> {
		const entries: LedgerEntry[] = [];
		const rootSessionId = this.#rootSessionId();
		if (rootSessionId !== undefined) entries.push(...(await this.#ledger({ costSession: rootSessionId }).entries()));
		const workflowId = this.#workflowId();
		if (workflowId !== undefined) entries.push(...(await this.#ledger(workflowId).entries()));
		return historicalGap(entries, sessionId, assistantTimestamps);
	}
}

/** Where an admitted {@link ReserveResult} must be settled; `undefined` when nothing was recorded. */
export function admissionTarget(result: ReserveResult): { ref: LedgerRef; operationId: string } | undefined {
	if (!result.admitted) return undefined;
	if (result.linked) return { ref: result.workflowId, operationId: result.operationId };
	if (result.costLedger)
		return { ref: { costSession: result.costLedger.sessionId }, operationId: result.costLedger.operationId };
	return undefined;
}
