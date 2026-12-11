import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { type OperationTag, resolveOperationTag } from "../budget/operation";
import { type TokenReport, tokenReportOf } from "../budget/token-awareness";
import type { Settings } from "../config/settings";
import { cfgSessionMaxCost, cfgSessionWarnCost } from "./settings";

/** `notice` source of cost-gate warnings and refusals. */
export const COST_GATE_NOTICE_SOURCE = "cost-gate";

/** Spend figures of a `session.warnCost` crossing. */
export interface CostWarningInfo {
	readonly spentUsd: number;
	readonly warnUsd: number;
	readonly maxUsd?: number;
}

/** A model request the cost gate refused to send. */
export interface CostCapRefusal {
	/** Session-tree spend in USD when the request was refused. */
	readonly spent: number;
	/** The `session.maxCost` cap in USD. */
	readonly cap: number;
	/** The gate that refused, when it is not the session cap (e.g. `workflow-envelope`). */
	readonly gate?: string;
	readonly message: string;
}

/** Rejects a model request the cost gate refused (the caller sends nothing). */
export class CostCapError extends Error {
	constructor(readonly refusal: CostCapRefusal) {
		super(refusal.message);
		this.name = "CostCapError";
	}
}

function usd(amount: number): string {
	return `$${amount.toFixed(amount < 0.01 ? 4 : 2)}`;
}

/** Context and options of one model request, as a {@link StreamFn} receives them. */
export type RequestContext = Parameters<StreamFn>[1];
export type RequestOptions = Parameters<StreamFn>[2];

/** Measured usage of a finished operation, in every budget unit. */
export interface MeasuredUsage {
	readonly usd: number;
	readonly tokens: number;
	/** The stream was aborted or failed: the usage is whatever the provider reported before it ended. */
	readonly partial?: true;
	/** Provider-reported token fields; absent fields are unknown. */
	readonly report?: TokenReport;
}

/** Provider-measured usage of `message`; an aborted or failed stream's usage is labeled `partial`. */
export function measuredUsage(message: AssistantMessage): MeasuredUsage {
	const usage = {
		usd: message.usage.cost.total,
		tokens: message.usage.totalTokens,
		report: tokenReportOf(message.usage),
	};
	return message.stopReason === "aborted" || message.stopReason === "error" ? { ...usage, partial: true } : usage;
}

/** A request admitted against a reservation; {@link settle} closes it with measured usage (`undefined` when none). */
export interface RequestAdmission {
	/** Ledger operation the request was recorded as. */
	readonly operationId: string;
	settle(usage: MeasuredUsage | undefined): void;
}

/**
 * The spend surface a session tree shares. {@link CostGate} implements it for the
 * root; a subagent worker holds a remote implementation that charges the root's
 * gate (`thread/services/runtime-remote.ts`).
 */
export interface CostGateApi {
	/** Session-tree spend in USD. */
	readonly spent: number;
	/** Whether `session.maxCost` is set, so requests can be refused at all. */
	readonly capped: boolean;
	/** Calls `onChange` after `session.maxCost` changes; returns the unsubscribe. */
	onCapChange(onChange: () => void): () => void;
	/**
	 * Calls `onWarning` when the tree's spend first crosses `session.warnCost` (any session in the
	 * tree may have charged it); returns the unsubscribe.
	 */
	onWarning(onWarning: (info: CostWarningInfo) => void): () => void;
	/** The refusal for the next model request, or `undefined` to send it. */
	check(): CostCapRefusal | undefined;
	/** Throws {@link CostCapError} when the next model request must not be sent. */
	admit(): void;
	/** Adds a finished response's cost. */
	record(cost: number): void;
	/** Records the response's cost once the provider finishes producing it. */
	meter(stream: AssistantMessageEventStream): AssistantMessageEventStream;
	/**
	 * Reserves the request's upper bound before it is sent and records it in the root's operation
	 * ledger under `tag`; throws {@link CostCapError} when refused. `undefined` result: nothing to
	 * settle. Gates without it admit through {@link check} alone.
	 */
	admitRequest?(
		model: Parameters<StreamFn>[0],
		context: RequestContext,
		options?: RequestOptions,
		tag?: Partial<OperationTag>,
	): Promise<RequestAdmission | undefined>;
	/**
	 * Records an already-sent request's usage as one ledger operation under `tag`, without
	 * admission (metering only: a request that must never be refused, e.g. auto-compaction).
	 */
	recordOperation?(model: Parameters<StreamFn>[0], usage: MeasuredUsage, tag: Partial<OperationTag>): void;
}

/** Throws {@link CostCapError} when `gate` refuses the next model request; every {@link CostGateApi.admit} does this. */
export function admitThroughGate(gate: CostGateApi): void {
	const refusal = gate.check();
	if (refusal) throw new CostCapError(refusal);
}

/**
 * Admits a request sent outside the guarded stream function: the session cap ({@link CostGateApi.admit}),
 * then the workflow reservation. Throws {@link CostCapError} when refused; settle the result once sent.
 */
export async function admitDirectRequest(
	gate: CostGateApi | undefined,
	model: Parameters<StreamFn>[0],
	context: RequestContext,
	options?: RequestOptions,
	tag?: Partial<OperationTag>,
): Promise<RequestAdmission | undefined> {
	if (!gate) return undefined;
	gate.admit();
	return gate.admitRequest?.(model, context, options, tag);
}

/**
 * Sends one direct request through {@link admitDirectRequest}, attributed to `request.tag`, and settles
 * its reservation with `measure(result)`, or as unknown when `send` throws.
 */
export async function sendThroughGate<T>(
	gate: CostGateApi | undefined,
	request: {
		model: Parameters<StreamFn>[0];
		context: RequestContext;
		options?: RequestOptions;
		tag: Partial<OperationTag>;
	},
	send: () => Promise<T>,
	measure: (result: T) => MeasuredUsage | undefined,
): Promise<T> {
	const admission = await admitDirectRequest(gate, request.model, request.context, request.options, request.tag);
	if (!admission) return send();
	let result: T;
	try {
		result = await send();
	} catch (error) {
		admission.settle(undefined);
		throw error;
	}
	admission.settle(measure(result));
	return result;
}

/** Records `stream`'s cost on `gate` once the provider finishes producing it; every {@link CostGateApi.meter} does this. */
export function meterThroughGate(gate: CostGateApi, stream: AssistantMessageEventStream): AssistantMessageEventStream {
	stream.result().then(
		message => gate.record(message.usage.cost.total),
		() => {},
	);
	return stream;
}

/**
 * Running spend of one session tree: the root session, its subagents, and
 * their side requests share one gate. The total starts from the root's
 * recorded spend (so a resumed session keeps its history) and adds every
 * response's cost as it finishes. Thresholds are read from the root's
 * settings on each check, so setting or changing `session.warnCost` /
 * `session.maxCost` applies to the next request.
 */
export class CostGate implements CostGateApi {
	readonly #settings: Settings;
	readonly #warn: (message: string, info: CostWarningInfo) => void;
	#spent: number;
	#warned: boolean;
	readonly #warningListeners = new Set<(info: CostWarningInfo) => void>();

	constructor(settings: Settings, recordedSpend: number, warn: (message: string, info: CostWarningInfo) => void) {
		this.#settings = settings;
		this.#warn = warn;
		this.#spent = recordedSpend;
		const warnCost = cfgSessionWarnCost.get(settings);
		// A session resumed past its warning threshold was warned in the run that crossed it.
		this.#warned = warnCost !== undefined && recordedSpend >= warnCost;
	}

	get spent(): number {
		return this.#spent;
	}

	/** Whether `session.maxCost` is set, so requests can be refused at all. */
	get capped(): boolean {
		return cfgSessionMaxCost.get(this.#settings) !== undefined;
	}

	/** Calls `onChange` after `session.maxCost` changes in the gate's settings; returns the unsubscribe. */
	onCapChange(onChange: () => void): () => void {
		return cfgSessionMaxCost.listen(this.#settings, () => onChange());
	}

	/** Listeners run after the root's own warning; subagent sessions sharing the gate use them. */
	onWarning(onWarning: (info: CostWarningInfo) => void): () => void {
		this.#warningListeners.add(onWarning);
		return () => {
			this.#warningListeners.delete(onWarning);
		};
	}

	/** The refusal for the next model request, or `undefined` to send it. */
	check(): CostCapRefusal | undefined {
		const cap = cfgSessionMaxCost.get(this.#settings);
		if (cap === undefined || this.#spent < cap) return undefined;
		return {
			spent: this.#spent,
			cap,
			message: `Cost cap reached: this session spent ${usd(this.#spent)} of its ${usd(cap)} cap (--max-cost / session.maxCost), so the next model request was not sent.`,
		};
	}

	/** Throws {@link CostCapError} when the next model request must not be sent. */
	admit(): void {
		admitThroughGate(this);
	}

	/** Adds a finished response's cost; warns once when the total first reaches `session.warnCost`. */
	record(cost: number): void {
		if (!(cost > 0)) return;
		this.#spent += cost;
		const warnCost = cfgSessionWarnCost.get(this.#settings);
		if (this.#warned || warnCost === undefined || this.#spent < warnCost) return;
		this.#warned = true;
		const info = { spentUsd: this.#spent, warnUsd: warnCost, maxUsd: cfgSessionMaxCost.get(this.#settings) };
		this.#warn(
			`Cost warning: this session has spent ${usd(this.#spent)}, past its ${usd(warnCost)} warning threshold (--warn-cost / session.warnCost).`,
			info,
		);
		for (const listener of Array.from(this.#warningListeners)) {
			try {
				listener(info);
			} catch {
				// A listener never breaks the charge.
			}
		}
	}

	/** Records the response's cost once the provider finishes producing it. */
	meter(stream: AssistantMessageEventStream): AssistantMessageEventStream {
		return meterThroughGate(this, stream);
	}
}

/**
 * Wraps a stream function so each request passes the gate current when it is
 * sent, and adds its cost to that gate. Wrap the function that sends one
 * provider attempt (inside concurrency slots and retry loops), so a request
 * that waited for a slot or retries is checked when it actually goes out.
 * `tag()` attributes each request to the sending session and its default channel; `onAdmitted`
 * learns each recorded operation (a session tracks the one a spawned subagent descends from).
 */
export function guardStreamFn(
	streamFn: StreamFn,
	currentGate: () => CostGateApi | undefined,
	tag?: () => Partial<OperationTag>,
	onAdmitted?: (operationId: string, tag: OperationTag) => void,
): StreamFn {
	return (model, context, options) => {
		const gate = currentGate();
		if (!gate) return streamFn(model, context, options);
		const refusal = gate.check();
		if (refusal) return Promise.reject(new CostCapError(refusal));
		const resolved = resolveOperationTag(tag?.());
		if (!gate.admitRequest) {
			const stream = streamFn(model, context, options);
			return stream instanceof Promise ? stream.then(sent => gate.meter(sent)) : gate.meter(stream);
		}
		return gate.admitRequest(model, context, options, resolved).then(async admission => {
			if (admission) onAdmitted?.(admission.operationId, resolved);
			let sent: AssistantMessageEventStream;
			try {
				sent = await streamFn(model, context, options);
			} catch (error) {
				admission?.settle(undefined);
				throw error;
			}
			if (admission) {
				sent.result().then(
					message => admission.settle(measuredUsage(message)),
					() => admission.settle(undefined),
				);
			}
			return gate.meter(sent);
		});
	};
}
