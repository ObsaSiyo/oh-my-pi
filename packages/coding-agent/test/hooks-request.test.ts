import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../src/config/settings";
import { forwardProviderFrames, syncProviderFrameForwarding } from "../src/sdk";
import { CostCapError } from "../src/session/cost-gate";
import {
	admitRequestThroughExtensions,
	nativeFrameForwarder,
	type RequestHooks,
	withRequestHooks,
	withRequestPurpose,
} from "../src/session/request-hooks";
import { generateSessionTitle } from "../src/utils/title-generator";
import { RequestMonitor } from "../src/session/request-trace";

describe("request hooks", () => {
	it("blocked admission refuses with the gate and emits cost_cap_refused", async () => {
		const events: unknown[] = [];
		const runner = {
			hasHandlers: () => true,
			emit: async (e: unknown) => {
				events.push(e);
			},
			emitRequestAdmission: async () => ({ block: true, reason: "budget", gate: "my-gate" }),
		};
		const refusal = await admitRequestThroughExtensions(runner as never, { provider: "anthropic", id: "m" }, 1.5, 2);
		expect(refusal?.message).toContain("my-gate");
		expect(events).toEqual([
			{ type: "cost_cap_refused", gate: "my-gate", reason: "budget", spentUsd: 1.5, maxUsd: 2 },
		]);
	});

	it("admits when no handler blocks", async () => {
		const runner = { hasHandlers: () => true, emit: async () => {}, emitRequestAdmission: async () => undefined };
		expect(
			await admitRequestThroughExtensions(runner as never, { provider: "p", id: "m" }, 0, undefined),
		).toBeUndefined();
	});

	it("forwards response frames only once subscribed", () => {
		const events: unknown[] = [];
		const monitor = new RequestMonitor();
		const model = { provider: "anthropic", id: "claude", baseUrl: "https://x" } as unknown as Model;
		const emitFrame = () => {
			const trace = monitor.begin(model);
			const stream = trace.instrument({});
			stream.onSseEvent?.({ event: "message_delta", data: "{}" } as never);
			return trace;
		};
		emitFrame();
		expect(events).toEqual([]);
		forwardProviderFrames(
			{ hasHandlers: () => true, emit: async (e: unknown) => void events.push(e) } as never,
			monitor,
		);
		const trace = emitFrame();
		expect(events).toEqual([
			{
				type: "provider_frame",
				requestId: trace.id,
				provider: "anthropic",
				model: "claude",
				event: "message_delta",
				data: "{}",
				purpose: "main",
			},
		]);
	});
});

describe("provider frame forwarding sync", () => {
	it("attaches while handlers exist and detaches when they go away", () => {
		const events: unknown[] = [];
		let handlers = true;
		const runner = { hasHandlers: () => handlers, emit: async (e: unknown) => void events.push(e) };
		const monitor = new RequestMonitor();
		const model = { provider: "p", id: "m", baseUrl: "https://x" } as unknown as Model;
		const frame = () =>
			monitor
				.begin(model)
				.instrument({})
				.onSseEvent?.({ event: "e", data: "d" } as never, model);
		let detach = syncProviderFrameForwarding(runner as never, monitor, undefined);
		const again = syncProviderFrameForwarding(runner as never, monitor, detach);
		expect(again).toBe(detach);
		frame();
		expect(events.length).toBe(1);
		handlers = false;
		detach = syncProviderFrameForwarding(runner as never, monitor, detach);
		expect(detach).toBeUndefined();
		frame();
		expect(events.length).toBe(1);
	});
});

describe("provider frame redaction and self-detach", () => {
	const model = { provider: "p", id: "m", baseUrl: "https://x" } as unknown as Model;

	it("redacts credentials in frame data", () => {
		const events: Array<{ data: string }> = [];
		const monitor = new RequestMonitor();
		forwardProviderFrames(
			{ hasHandlers: () => true, emit: async (e: never) => void events.push(e) } as never,
			monitor,
		);
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ";
		monitor
			.begin(model)
			.instrument({})
			.onSseEvent?.({ event: "e", data: `{"key":"${secret}"}` } as never, model);
		expect(events.length).toBe(1);
		expect(events[0].data).not.toContain(secret);
	});

	it("unsubscribes at the first frame after the last handler is gone, and re-attaches on sync", () => {
		const events: unknown[] = [];
		let handlers = true;
		const runner = { hasHandlers: () => handlers, emit: async (e: unknown) => void events.push(e) };
		const monitor = new RequestMonitor();
		let observed = 0;
		monitor.observeBodies(() => void observed++);
		const frame = () =>
			monitor
				.begin(model)
				.instrument({})
				.onSseEvent?.({ event: "e", data: "d" } as never, model);
		const detach = syncProviderFrameForwarding(runner as never, monitor, undefined);
		handlers = false;
		frame();
		expect(events.length).toBe(0);
		handlers = true;
		const next = syncProviderFrameForwarding(runner as never, monitor, detach);
		expect(next).not.toBe(detach);
		frame();
		expect(events.length).toBe(1);
		expect(observed).toBe(2);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

function fakeHooks(block: boolean, handled: Array<"request_admission" | "provider_frame"> = ["request_admission"]) {
	const admissions: unknown[] = [];
	const frames: unknown[] = [];
	const hooks: RequestHooks = {
		runner: {
			hasHandlers: (name: string) => (handled as string[]).includes(name),
			emit: async (e: { type: string }) => {
				if (e.type === "provider_frame") frames.push(e);
			},
			emitRequestAdmission: async (e: unknown) => {
				admissions.push(e);
				return block ? { block: true, reason: "no", gate: "g" } : undefined;
			},
		} as never,
		spend: () => ({ spentUsd: 0.5, maxUsd: 1 }),
	};
	return { hooks, admissions, frames };
}

describe("side-request admission", () => {
	const model = { provider: "p", id: "m" } as unknown as Model;

	it("emits purpose and refuses a blocked side request without sending it", async () => {
		const { hooks, admissions } = fakeHooks(true);
		let sent = 0;
		const streamFn = withRequestHooks((() => void sent++) as never, hooks, "side");
		await expect(Promise.resolve(streamFn(model, { messages: [] }))).rejects.toBeInstanceOf(CostCapError);
		expect(sent).toBe(0);
		expect(admissions).toEqual([
			{ type: "request_admission", provider: "p", model: "m", spentUsd: 0.5, maxUsd: 1, purpose: "side" },
		]);
	});

	it("a title forked as a side turn reports purpose title, through option spreads", async () => {
		const { hooks, admissions } = fakeHooks(true);
		const side = withRequestHooks((() => {}) as never, hooks, "side");
		// The session's side stream re-spreads options before they reach the hooked stream function.
		const sessionSide = (m: Model, c: never, o: ai.SimpleStreamOptions) =>
			side(m, c, { ...o, omitDemotedReasoning: true });
		await expect(
			Promise.resolve(sessionSide(model, { messages: [] } as never, withRequestPurpose({}, "title"))),
		).rejects.toBeInstanceOf(CostCapError);
		expect(admissions).toMatchObject([{ purpose: "title" }]);
	});

	it("calls straight through without handlers", () => {
		const marker = {};
		const { hooks } = fakeHooks(false, []);
		const streamFn = withRequestHooks((() => marker) as never, hooks, "side");
		expect(streamFn(model, { messages: [] }) as unknown).toBe(marker);
	});

	it("forwards side-request frames redacted with the purpose, keeping the caller's onSseEvent", async () => {
		const { hooks, frames } = fakeHooks(false, ["provider_frame"]);
		const seen: string[] = [];
		const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ";
		const streamFn = withRequestHooks(
			((_m: unknown, _c: unknown, options: ai.SimpleStreamOptions) => {
				options.onSseEvent?.({ event: "delta", data: `{"k":"${secret}"}` } as never);
				options.onSseEvent?.({ comment: "keep-alive", data: "" } as never);
			}) as never,
			hooks,
			"advisor",
		);
		await streamFn(model, { messages: [] }, { onSseEvent: event => void seen.push(event.data) });
		expect(seen.length).toBe(2);
		expect(frames).toHaveLength(1);
		const frame = frames[0] as { purpose: string; data: string; provider: string; event: string };
		expect(frame).toMatchObject({
			type: "provider_frame",
			provider: "p",
			model: "m",
			event: "delta",
			purpose: "advisor",
		});
		expect(frame.data).not.toContain(secret);
	});
});

describe("title generation admission", () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5") as Model<Api>;
	const settings = () => Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
	const registry = {
		getAvailable: () => [model],
		getApiKey: async () => "test-key",
		getApiKeyForProvider: async () => "test-key",
		authStorage: { rotateSessionCredential: async () => false },
		resolver: () => async () => "test-key",
	} as never;
	const title = (hooks: RequestHooks) =>
		generateSessionTitle(
			"Investigate the resolver",
			registry,
			settings(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			hooks,
		);

	it("a blocked title request is never sent and leaves the session untitled", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const { hooks, admissions } = fakeHooks(true);
		expect(await title(hooks)).toBeNull();
		expect(complete).not.toHaveBeenCalled();
		expect(admissions).toMatchObject([{ type: "request_admission", purpose: "title", model: model.id }]);
	});

	it("an admitted title request is sent", async () => {
		vi.spyOn(ai, "completeSimple").mockImplementation(
			async () =>
				({ stopReason: "stop", content: [{ type: "text", text: "<title>Resolver Work</title>" }] }) as never,
		);
		const { hooks } = fakeHooks(false);
		expect(await title(hooks)).toBe("Resolver Work");
	});
});

describe("native judgment frames", () => {
	const model = { provider: "typesafe", id: "jev" };

	it("emits one redacted judgment frame per response while handled", async () => {
		const events: Array<Record<string, unknown>> = [];
		const hooks = {
			runner: {
				hasHandlers: (type: string) => type === "provider_frame",
				emit: async (e: Record<string, unknown>) => void events.push(e),
				emitRequestAdmission: async () => undefined,
			},
			spend: () => ({ spentUsd: 0, maxUsd: undefined }),
		} as unknown as RequestHooks;
		const onResponse = nativeFrameForwarder(hooks, "judgment", model);
		expect(onResponse).toBeDefined();
		onResponse?.(
			{ answers: { q: true }, apiKey: "sk-ant-api03-SECRETSECRETSECRETSECRET" },
			{ questions: { q: "ok?" }, apiKey: "sk-ant-api03-REQSECRETREQSECRETREQSECRET" },
		);
		expect(events).toHaveLength(1);
		const [frame] = events;
		expect(frame).toMatchObject({
			type: "provider_frame",
			provider: "typesafe",
			model: "jev",
			event: null,
			purpose: "judgment",
		});
		expect(frame.data as string).toContain('"answers"');
		expect(frame.data as string).not.toContain("SECRETSECRET");
		expect(frame.request as string).toContain('"questions"');
		expect(frame.request as string).not.toContain("REQSECRET");
	});

	it("installs no callback without provider_frame handlers", () => {
		const hooks = {
			runner: { hasHandlers: () => false, emit: async () => {}, emitRequestAdmission: async () => undefined },
			spend: () => ({ spentUsd: 0, maxUsd: undefined }),
		} as unknown as RequestHooks;
		expect(nativeFrameForwarder(hooks, "judgment", model)).toBeUndefined();
		expect(nativeFrameForwarder(undefined, "judgment", model)).toBeUndefined();
	});

	it("NativeJudge reports each successful response once", async () => {
		const payloads: unknown[] = [];
		const judge = new ai.NativeJudge({
			apiKey: "k",
			baseUrl: "https://judge.invalid",
			fetch: (async () => Response.json({ answers: { ok: true } })) as never,
			onResponse: payload => payloads.push(payload),
		});
		await judge.judge({ questions: { ok: { type: "bool", question: "ok?" } } } as never).catch(() => {});
		expect(payloads).toEqual([{ answers: { ok: true } }]);
	});
});
