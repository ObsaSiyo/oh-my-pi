/**
 * `request_admission` and `provider_frame` for model requests outside the main loop's request
 * trace: side requests, advisors, compaction, titles, edit repair, judgments, eval completions
 * and skill descriptions. Zero work while no extension handles either event.
 */
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessageEventStream, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { redactPayload } from "../automation/redact";
import type { ExtensionRunner } from "../extensibility/extensions/runner";
import { CostCapError, type CostCapRefusal } from "./cost-gate";

export type RequestHookRunner = Pick<ExtensionRunner, "hasHandlers" | "emit" | "emitRequestAdmission">;

/** The extension runner a request reports to, and the spend its admission event carries. */
export interface RequestHooks {
	readonly runner: RequestHookRunner;
	spend(): { spentUsd: number; maxUsd: number | undefined };
}

/**
 * Runs `request_admission` for one model request. A block becomes a {@link CostCapRefusal}
 * (reported like a `session.maxCost` stop) and emits `cost_cap_refused` with the blocking gate.
 */
export async function admitRequestThroughExtensions(
	runner: RequestHookRunner,
	model: { provider: string; id: string },
	spentUsd: number,
	maxUsd: number | undefined,
	signal?: AbortSignal,
	purpose = "main",
): Promise<CostCapRefusal | undefined> {
	const result = await runner.emitRequestAdmission(
		{ type: "request_admission", provider: model.provider, model: model.id, spentUsd, maxUsd, purpose },
		signal,
	);
	if (!result?.block) return undefined;
	const reason = result.reason ?? "request refused";
	if (runner.hasHandlers("cost_cap_refused")) {
		void runner.emit({ type: "cost_cap_refused", gate: result.gate, reason, spentUsd, maxUsd }).catch(() => {});
	}
	return { spent: spentUsd, cap: maxUsd ?? 0, message: `Request refused by ${result.gate}: ${reason}` };
}

/**
 * Side requests are not traced by the session's request monitor, so their frames number from
 * their own sequence; `purpose` tells them apart from main-loop frames.
 */
let nextSideRequestId = 1;

/** `options` with `onSseEvent` also forwarding redacted frames as `provider_frame`, while handled. */
export function forwardRequestFrames<O extends SimpleStreamOptions>(
	hooks: RequestHooks | undefined,
	purpose: string,
	model: Model<Api>,
	options: O,
): O {
	return hooks ? (withFrameForwarding(hooks.runner, purpose, model, options) as O) : options;
}

/**
 * For non-streaming requests (native judgments): a callback emitting each parsed JSON response as
 * one redacted `provider_frame` (`event: null`). `undefined` without hooks or `provider_frame` handlers.
 */
export function nativeFrameForwarder(
	hooks: RequestHooks | undefined,
	purpose: string,
	model: { provider: string; id: string },
): ((payload: unknown, request: unknown) => void) | undefined {
	const runner = hooks?.runner;
	if (!runner?.hasHandlers("provider_frame")) return undefined;
	return (payload, request) => {
		if (!runner.hasHandlers("provider_frame")) return;
		void runner
			.emit({
				type: "provider_frame",
				requestId: nextSideRequestId++,
				provider: model.provider,
				model: model.id,
				event: null,
				data: JSON.stringify(redactPayload(payload)),
				purpose,
				request: JSON.stringify(redactPayload(request)),
			})
			.catch(() => {});
	};
}

function withFrameForwarding<O extends SimpleStreamOptions>(
	runner: RequestHookRunner,
	purpose: string,
	model: Model<Api>,
	options: O | undefined,
): O | undefined {
	if (!runner.hasHandlers("provider_frame")) return options;
	const requestId = nextSideRequestId++;
	const inner = options?.onSseEvent;
	return {
		...options,
		onSseEvent: (event, frameModel) => {
			if (event.comment === undefined && runner.hasHandlers("provider_frame")) {
				void runner
					.emit({
						type: "provider_frame",
						requestId,
						provider: model.provider,
						model: model.id,
						event: event.event,
						data: redactPayload(event.data),
						purpose,
					})
					.catch(() => {});
			}
			inner?.(event, frameModel);
		},
	} as O;
}

/**
 * Sends one model request through `request_admission` (tagged `purpose`) and, while handled,
 * forwards its frames as `provider_frame`. A block rejects with {@link CostCapError} before
 * `send` runs. Without hooks or handlers, calls `send(options)` straight through.
 */
export function hookRequest<T, O extends SimpleStreamOptions>(
	hooks: RequestHooks | undefined,
	purpose: string,
	model: Model<Api>,
	options: O | undefined,
	send: (options: O | undefined) => T,
): T | Promise<Awaited<T>> {
	if (!hooks) return send(options);
	const { runner } = hooks;
	if (!runner.hasHandlers("request_admission")) return send(withFrameForwarding(runner, purpose, model, options));
	const { spentUsd, maxUsd } = hooks.spend();
	return admitRequestThroughExtensions(runner, model, spentUsd, maxUsd, options?.signal, purpose).then(blocked => {
		if (blocked) throw new CostCapError(blocked);
		return send(withFrameForwarding(runner, purpose, model, options));
	}) as Promise<Awaited<T>>;
}

const REQUEST_PURPOSE = Symbol("requestPurpose");

/**
 * `options` tagged with the purpose a shared stream function (side, advisor) reports for this
 * request instead of its own, e.g. a title forked as a side turn. The tag survives object spreads.
 */
export function withRequestPurpose<O extends SimpleStreamOptions>(options: O, purpose: string): O {
	return { ...options, [REQUEST_PURPOSE]: purpose };
}

function requestPurposeOf(options: SimpleStreamOptions | undefined): string | undefined {
	return (options as { [REQUEST_PURPOSE]?: string } | undefined)?.[REQUEST_PURPOSE];
}

/** `streamFn` with every attempt passing {@link hookRequest} under `purpose` (or the request's {@link withRequestPurpose} tag). */
export function withRequestHooks(streamFn: StreamFn, hooks: RequestHooks, purpose: string): StreamFn {
	return (model, context, options) =>
		hookRequest(hooks, requestPurposeOf(options) ?? purpose, model, options, sent =>
			streamFn(model, context, sent),
		) as AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
}

/**
 * Runs `request_admission` (tagged `purpose`) for a request sent where its options are out of
 * reach; throws {@link CostCapError} on a block. Resolves at once without hooks or handlers.
 */
export async function admitHookedRequest(
	hooks: RequestHooks | undefined,
	purpose: string,
	model: { provider: string; id: string },
	signal?: AbortSignal,
): Promise<void> {
	if (!hooks?.runner.hasHandlers("request_admission")) return;
	const { spentUsd, maxUsd } = hooks.spend();
	const blocked = await admitRequestThroughExtensions(hooks.runner, model, spentUsd, maxUsd, signal, purpose);
	if (blocked) throw new CostCapError(blocked);
}

/** {@link RequestHooks} over `runner`, reporting `gate`'s spend and `maxUsd()`; `undefined` without a runner. */
export function createRequestHooks(
	runner: RequestHookRunner | undefined,
	gate: () => { readonly spent: number } | undefined,
	maxUsd: () => number | undefined,
): RequestHooks | undefined {
	return runner ? { runner, spend: () => ({ spentUsd: gate()?.spent ?? 0, maxUsd: maxUsd() }) } : undefined;
}
