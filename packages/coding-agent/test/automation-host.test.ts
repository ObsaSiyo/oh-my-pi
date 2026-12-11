import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AutomationHost, startAutomationHost } from "../src/automation/host";
import type { AgentSession } from "../src/session/agent-session";

const hosts: AutomationHost[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const host of hosts.splice(0)) host.stop();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function startHost(
	confirm: (title: string, signal: AbortSignal) => Promise<boolean>,
	admit: () => Promise<"queued" | "started"> = async () => "queued",
	isStreaming = true,
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-automation-host-"));
	dirs.push(dir);
	const sent: string[] = [];
	const modes: Array<string | undefined> = [];
	const session = {
		subscribe: () => () => {},
		isStreaming,
		extensionRunner: undefined,
		scheduledPrompts: { prompts: [], onChange: () => () => {}, onEvent: () => () => {} },
		subagentObservers: undefined,
		sessionFile: undefined,
		sessionManager: { getSessionId: () => "session-1" },
		getTodoPhases: () => [],
		admissionContext: () => ({}),
	} as unknown as AgentSession;
	const host = startAutomationHost({
		sessionId: () => "session-1",
		session: () => session,
		interrupt: async () => "idle" as never,
		confirm: (title, _message, signal) => confirm(title, signal),
		isShuttingDown: () => false,
		loop: () => null,
		sendPrompt: (prompt, mode) => {
			sent.push(prompt);
			modes.push(mode);
			return admit();
		},
		controls: () => ({}) as never,
		onPublished: () => {},
		onUnavailable: () => {},
		endpointOptions: { dir },
		journalOptions: { dir: null },
	});
	hosts.push(host);
	return { host, sent, modes };
}

describe("automation host steering", () => {
	it("steers only after the host confirms, through the session's steering admission", async () => {
		const titles: string[] = [];
		let approve = false;
		const { host, sent, modes } = startHost(async title => {
			titles.push(title);
			return approve;
		});
		expect(await host.controller.queuePrompt("update todos", "steer")).toMatchObject({ ok: false, error: "denied" });
		expect(sent).toEqual([]);
		approve = true;
		expect(await host.controller.queuePrompt("update todos", "steer")).toMatchObject({ ok: true });
		expect(titles).toHaveLength(2);
		expect(sent).toEqual(["update todos"]);
		expect(modes).toEqual(["steer"]);
		expect(host.approvals.list().map(a => a.kind)).toEqual(["queue_prompt", "queue_prompt"]);
	});
});

describe("automation host confirmation", () => {
	it("refuses a second request as busy while the first confirmation is open", async () => {
		let confirms = 0;
		const gate = Promise.withResolvers<boolean>();
		const { host, sent } = startHost(() => {
			confirms++;
			return gate.promise;
		});
		const first = host.controller.queuePrompt("one");
		const second = host.controller.queuePrompt("two");
		expect(await second).toMatchObject({ ok: false, error: "busy" });
		gate.resolve(true);
		expect(await first).toMatchObject({ ok: true });
		expect(confirms).toBe(1);
		expect(sent).toEqual(["one"]);
	});

	it("aborts an open confirmation on stop and refuses a late approval", async () => {
		const gate = Promise.withResolvers<boolean>();
		let confirmSignal: AbortSignal | undefined;
		const { host, sent } = startHost((_title, signal) => {
			confirmSignal = signal;
			return gate.promise;
		});
		const result = host.controller.queuePrompt("one");
		await Promise.resolve();
		await Promise.resolve();
		host.stop();
		expect(confirmSignal?.aborted).toBe(true);
		gate.resolve(true);
		expect(await result).toMatchObject({ ok: false });
		expect(sent).toEqual([]);
		expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "queue_prompt", state: "stale" })]);
	});

	it("reports the admission the session actually gave the prompt, not the idle state it saw first", async () => {
		// Another prompt takes the session between the reply decision and the send: this one is queued.
		const { host } = startHost(
			async () => true,
			async () => "queued",
			false,
		);
		const result = await host.controller.queuePrompt("one");
		expect(result).toMatchObject({ ok: true, value: { admission: "queued" } });
	});

	it("refuses a prompt the session rejected instead of reporting it sent", async () => {
		const { host } = startHost(
			async () => true,
			async () => {
				throw new Error("Agent is busy");
			},
			false,
		);
		expect(await host.controller.queuePrompt("one")).toMatchObject({ ok: false, error: "unavailable" });
	});

	it("records an unanswered confirmation as timeout and refuses it at exactly two minutes", async () => {
		vi.useFakeTimers();
		try {
			let confirmSignal: AbortSignal | undefined;
			const { host, sent } = startHost((_title, signal) => {
				const { promise, resolve } = Promise.withResolvers<boolean>();
				confirmSignal = signal;
				signal.addEventListener("abort", () => resolve(false), { once: true });
				return promise;
			});
			const result = host.controller.queuePrompt("one");
			for (let i = 0; i < 5; i++) await Promise.resolve();
			expect(confirmSignal).toBeDefined();
			vi.advanceTimersByTime(119_999);
			expect(confirmSignal?.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(confirmSignal?.aborted).toBe(true);
			expect(await result).toMatchObject({ ok: false, error: "denied" });
			expect(sent).toEqual([]);
			expect(host.approvals.list()).toEqual([expect.objectContaining({ kind: "queue_prompt", state: "timeout" })]);
		} finally {
			vi.useRealTimers();
		}
	});
});
