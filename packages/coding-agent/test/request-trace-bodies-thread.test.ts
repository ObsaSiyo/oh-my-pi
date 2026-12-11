import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	FORWARDED_BODY_MAX_CHARS,
	FORWARDED_TRACE_BUDGET_CHARS,
	forwardRequestBodies,
	type RequestBody,
	RequestMonitor,
	type RequestTrace,
} from "../src/session/request-trace";

const model = { provider: "p", id: "m", baseUrl: "https://example.test" } as unknown as Model;

/** A worker monitor forwarding to a main-thread mirror monitor, wired like the session bridge. */
function link() {
	const home = new RequestMonitor();
	const main = new RequestMonitor();
	let stop: (() => void) | undefined;
	const posted: RequestBody[][] = [];
	main.onBodyObservers(on => {
		if (on) {
			stop ??= forwardRequestBodies(home, bodies => {
				posted.push(bodies);
				main.mirrorBodies(bodies);
			});
		} else {
			stop?.();
			stop = undefined;
		}
	});
	return { home, main, posted };
}

function frame(trace: RequestTrace, data: string): void {
	trace.instrument({}).onSseEvent!({ event: "message", data } as never, model);
}

describe("request bodies across threads", () => {
	it("forwards bodies only while the mirror's monitor is observed", async () => {
		const { home, main, posted } = link();
		const trace = home.begin(model);
		trace.recordPayload({ a: 1 });
		await Promise.resolve();
		expect(posted).toHaveLength(0);

		const seen: RequestBody[] = [];
		const off = main.observeBodies(body => seen.push(body));
		trace.recordPayload({ a: 2 });
		frame(trace, "hello");
		await Promise.resolve();
		expect(seen).toEqual([
			{ traceId: trace.id, kind: "request", payload: { a: 2 } },
			{ traceId: trace.id, kind: "response_frame", event: "message", data: "hello" },
		]);
		expect(posted).toHaveLength(1);

		off();
		frame(trace, "later");
		await Promise.resolve();
		expect(seen).toHaveLength(2);
		expect(posted).toHaveLength(1);
	});

	it("caps bodies and marks a trace past its budget once", async () => {
		const { home, main } = link();
		const seen: RequestBody[] = [];
		main.observeBodies(body => seen.push(body));
		const trace = home.begin(model);
		const big = "x".repeat(FORWARDED_BODY_MAX_CHARS + 10);
		const count = FORWARDED_TRACE_BUDGET_CHARS / FORWARDED_BODY_MAX_CHARS + 3;
		for (let i = 0; i < count; i++) frame(trace, big);
		await Promise.resolve();
		const frames = seen.filter(b => b.kind === "response_frame");
		expect(frames.every(b => b.kind === "response_frame" && b.data.length <= FORWARDED_BODY_MAX_CHARS)).toBe(true);
		expect(frames.filter(b => b.kind === "response_frame" && b.event === "truncated")).toHaveLength(1);
		expect(frames.at(-1)).toMatchObject({ event: "truncated" });
		expect(frames).toHaveLength(FORWARDED_TRACE_BUDGET_CHARS / FORWARDED_BODY_MAX_CHARS + 1);
	});
});
