import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AutomationHost } from "../src/automation/host";
import type { AdmissionContext } from "../src/budget/admission";
import type { AutomationRequestResult } from "../src/extensibility/extensions/types";
import { startRpcAutomationHost } from "../src/modes/rpc/rpc-automation";
import type { RpcGoalCommand } from "../src/modes/rpc/rpc-goal";
import { parseRpcLoopCondition, RpcPendingExtensionRequests, requestRpcDialog } from "../src/modes/rpc/rpc-mode";
import type { AgentSession } from "../src/session/agent-session";

let host: AutomationHost | undefined;
let dir: string | undefined;

afterEach(() => {
	host?.stop();
	host = undefined;
	if (dir) fs.rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

/** An RPC host with the endpoint on; `decision` is what an `automation_request` handler returns, if any. */
async function setup(
	decision?: AutomationRequestResult["decision"],
	goalState?: unknown,
	admission: AdmissionContext = {},
) {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-automation-"));
	const scheduled: { id: number; text: string; dueAt: number }[] = [];
	const requests: { op: string; sessionId: string }[] = [];
	const session = {
		sessionManager: { getSessionId: () => "s1" },
		subscribe: () => () => {},
		isStreaming: false,
		getGoalModeState: () => goalState,
		admissionContext: () => admission,
		getTodoPhases: () => [],
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
		getContextUsage: () => undefined,
		getSessionStats: () => ({}),
		getAsyncJobSnapshot: () => undefined,
		scheduledPrompts: {
			get prompts() {
				return scheduled;
			},
			add: (text: string, dueAt: number) => {
				const added = { id: scheduled.length + 1, text, dueAt };
				scheduled.push(added);
				return added;
			},
			cancel: () => false,
		},
		resolveRateLimitResetAt: async () => undefined,
		extensionRunner: decision && {
			hasHandlers: (type: string) => type === "automation_request",
			emitAutomationRequest: async (event: { op: string; sessionId: string }) => {
				requests.push({ op: event.op, sessionId: event.sessionId });
				return { decision };
			},
		},
	} as unknown as AgentSession;
	const loopStarts: unknown[][] = [];
	const goalOps: RpcGoalCommand[] = [];
	const published = Promise.withResolvers<string>();
	const frames: Record<string, unknown>[] = [];
	const firstFrame = Promise.withResolvers<Record<string, unknown>>();
	const pending = new RpcPendingExtensionRequests();
	host = startRpcAutomationHost({
		session,
		confirm: (title, message, signal) =>
			requestRpcDialog(
				pending,
				frame => {
					frames.push(frame as Record<string, unknown>);
					firstFrame.resolve(frame as Record<string, unknown>);
				},
				{ signal },
				false,
				{ method: "confirm", title, message },
				response => "confirmed" in response && response.confirmed,
			),
		isShuttingDown: () => false,
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
		sendPrompt: async () => "started",
		loop: {
			state: () => null,
			start: async (...args) => {
				loopStarts.push(args);
			},
			stop: () => {},
		},
		goal: {
			handle: async command => {
				goalOps.push(command);
				return {} as never;
			},
		},
		warn: message => published.reject(new Error(message)),
		onPublished: endpoint => published.resolve(endpoint),
		endpointOptions: { dir },
		journalOptions: { dir: null },
	});
	await published.promise;
	return { host, scheduled, requests, frames, pending, loopStarts, goalOps, firstFrame: firstFrame.promise };
}

describe("RPC automation endpoint", () => {
	it("lets an allowing automation_request handler skip the client confirm and records it", async () => {
		const { host, scheduled, requests, frames } = await setup("allow");
		const result = await host.controller.addSchedule("hello", "5m");
		expect(result).toMatchObject({ ok: true });
		expect(scheduled.map(prompt => prompt.text)).toEqual(["hello"]);
		expect(requests).toEqual([{ op: "schedule_add", sessionId: "s1" }]);
		expect(frames).toEqual([]);
		expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "schedule_add", state: "approved" })]);
	});

	it("refuses when an automation_request handler denies and records the denial", async () => {
		const { host, scheduled, frames } = await setup("deny");
		const result = await host.controller.queuePrompt("hello");
		expect(result).toMatchObject({ ok: false, error: "denied" });
		expect(scheduled).toEqual([]);
		expect(frames).toEqual([]);
		expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "queue_prompt", state: "denied" })]);
	});

	it("asks the RPC client with a confirm request when no handler decides", async () => {
		const { host, scheduled, pending, firstFrame } = await setup();
		const result = host.controller.addSchedule("hello", "5m");
		const frame = await firstFrame;
		expect(frame).toMatchObject({
			type: "extension_ui_request",
			method: "confirm",
			title: "Automation: schedule prompt?",
		});
		expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "schedule_add", state: "pending" })]);
		pending
			.get(frame.id as string)!
			.resolve({ type: "extension_ui_response", id: frame.id, confirmed: true } as never);
		expect((await result).ok).toBe(true);
		expect(scheduled.map(prompt => prompt.text)).toEqual(["hello"]);
		expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "schedule_add", state: "approved" })]);
	});
});

describe("RPC automation loop and goal ops", () => {
	it("starts an approved loop with its --until condition", async () => {
		const { host, loopStarts, requests } = await setup("allow");
		const condition = { command: "bun test", until: true };
		const result = await host.controller.startLoop("fix it", { kind: "iterations", iterations: 3 }, condition);
		expect(result).toMatchObject({ ok: true });
		expect(requests).toEqual([{ op: "loop_start", sessionId: "s1" }]);
		expect(loopStarts).toEqual([["fix it", { kind: "iterations", iterations: 3 }, condition]]);
	});

	it("replaces an active goal after approval instead of refusing", async () => {
		const { host, goalOps, requests } = await setup("allow", { enabled: true, goal: { status: "active" } });
		const result = await host.controller.setGoal("new objective");
		expect(result).toMatchObject({ ok: true });
		expect(requests).toEqual([{ op: "goal_set", sessionId: "s1" }]);
		expect(goalOps).toEqual([{ op: "replace", objective: "new objective" }]);
		expect(host.approvals.list()).toEqual([
			expect.objectContaining({ kind: "goal_set", title: "Automation: replace goal?", state: "approved" }),
		]);
	});

	it("does not replace the goal when the policy denies", async () => {
		const { host, goalOps } = await setup("deny", { enabled: true, goal: { status: "active" } });
		expect(await host.controller.setGoal("new objective")).toMatchObject({ ok: false, error: "denied" });
		expect(goalOps).toEqual([]);
	});
});

describe("parseRpcLoopCondition", () => {
	it("maps while/until to the /loop condition and rejects both or empty", () => {
		expect(parseRpcLoopCondition(undefined, undefined)).toBeUndefined();
		expect(parseRpcLoopCondition("test -f x", undefined)).toEqual({ command: "test -f x", until: false });
		expect(parseRpcLoopCondition(undefined, "bun test")).toEqual({ command: "bun test", until: true });
		expect(typeof parseRpcLoopCondition("a", "b")).toBe("string");
		expect(typeof parseRpcLoopCondition(" ", undefined)).toBe("string");
	});

	it("withdraws a pending client confirm when the endpoint stops and does not act on a late answer", async () => {
		const { host, scheduled, pending, firstFrame } = await setup();
		const result = host.controller.addSchedule("hello", "5m");
		const frame = await firstFrame;
		host.stop();
		// The open confirm is cancelled at once instead of lingering until its timeout.
		expect(pending.get(frame.id as string)).toBeUndefined();
		expect(await result).toMatchObject({ ok: false });
		expect(scheduled).toEqual([]);
	});
});

describe("RPC automation budget admission", () => {
	it("refuses turn-starting ops with budget_exhausted before any approval opens", async () => {
		const capped = { check: () => ({ spent: 2, cap: 1, message: "Cost cap reached" }) };
		const { host, scheduled, frames, requests, loopStarts } = await setup(undefined, undefined, { costGate: capped });
		const queued = await host.controller.queuePrompt("hello");
		const scheduledResult = await host.controller.addSchedule("hello", "5m");
		const loop = await host.controller.startLoop("fix it", { kind: "iterations", iterations: 3 }, undefined);
		for (const result of [queued, scheduledResult, loop]) {
			expect(result).toMatchObject({ ok: false, error: "budget_exhausted" });
			expect((result as { message: string }).message).toStartWith("session.maxCost:");
		}
		expect(frames).toEqual([]);
		expect(requests).toEqual([]);
		expect(host.approvals.list()).toEqual([]);
		expect(scheduled).toEqual([]);
		expect(loopStarts).toEqual([]);
	});
});
