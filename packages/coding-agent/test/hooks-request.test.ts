import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { admitRequestThroughExtensions, forwardProviderFrames, syncProviderFrameForwarding } from "../src/sdk";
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
		forwardProviderFrames({ emit: async (e: unknown) => void events.push(e) } as never, monitor);
		const trace = emitFrame();
		expect(events).toEqual([
			{
				type: "provider_frame",
				requestId: trace.id,
				provider: "anthropic",
				model: "claude",
				event: "message_delta",
				data: "{}",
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
