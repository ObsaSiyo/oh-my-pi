import { afterEach, describe, expect, it } from "bun:test";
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

function startHost(confirm: (title: string) => Promise<boolean>) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-automation-host-"));
	dirs.push(dir);
	const sent: string[] = [];
	const session = {
		subscribe: () => () => {},
		isStreaming: true,
		extensionRunner: undefined,
		scheduledPrompts: { prompts: [], onChange: () => () => {}, onEvent: () => () => {} },
		subagentObservers: undefined,
		sessionFile: undefined,
		sessionManager: { getSessionId: () => "session-1" },
		getTodoPhases: () => [],
	} as unknown as AgentSession;
	const host = startAutomationHost({
		sessionId: () => "session-1",
		session: () => session,
		interrupt: async () => "idle" as never,
		confirm: (title, _message, _signal) => confirm(title),
		isShuttingDown: () => false,
		loop: () => null,
		sendPrompt: prompt => sent.push(prompt),
		controls: () => ({}) as never,
		onPublished: () => {},
		onUnavailable: () => {},
		endpointOptions: { dir },
		journalOptions: { dir: null },
	});
	hosts.push(host);
	return { host, sent };
}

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
});
