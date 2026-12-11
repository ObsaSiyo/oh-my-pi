import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ObservationJournal } from "../src/automation/observation";
import { createRunsObservation } from "../src/automation/observe-runs";
import { createTraceLogsObservation } from "../src/automation/observe-trace-logs";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent } from "../src/session/agent-session-events";
import { RequestMonitor } from "../src/session/request-trace";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const model = { provider: "anthropic", id: "claude", baseUrl: "https://api.example.com" } as unknown as Model;

describe("session switch while a trace capture runs", () => {
	it("ends the capture with reason session_switched before the switch", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-switch-"));
		dirs.push(dir);
		const requests = new RequestMonitor();
		const journal = new ObservationJournal("s1", { dir: null });
		let sessionId = "s1";
		const module = createTraceLogsObservation(
			{
				journal,
				session: () =>
					({
						requests,
						sessionFile: undefined,
						sessionManager: { getSessionId: () => sessionId },
					}) as unknown as AgentSession,
				sessionId: () => sessionId,
				approve: async () => "ok",
				interrupt: async () => ({ wasStreaming: false, stopped: [] }),
			},
			{ logFile: () => path.join(dir, "omp.log"), captureDir: dir },
		);
		const detach = module.attach();
		const started = (await module.ops.trace_capture.handler({ action: "start" })) as { value: { file: string } };
		sessionId = "s2";
		journal.switchSession("s2");
		// The new session's requests must not land in the old session's capture file.
		requests.begin(model).end();
		const lines = fs
			.readFileSync(started.value.file, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(lines.map(line => line.type)).toEqual(["capture_start", "capture_end"]);
		expect(lines[1]).toMatchObject({ reason: "session_switched" });
		expect(module.status?.()).toEqual({ traceCapture: null });
		const page = await journal.events(0, 20, 0);
		const events = page.kind === "events" ? page.events : [];
		// A known stop, reported before the switch, not an uncertain interruption.
		expect(events.map(event => event.type)).toEqual(["trace_capture", "trace_capture", "session_switched"]);
		expect(events[1].data).toMatchObject({ state: "stopped", reason: "session_switched" });
		expect(await module.ops.trace_capture.handler({ action: "stop" })).toMatchObject({
			ok: true,
			value: { reason: "session_switched", alreadyStopped: true },
		});
		detach();
		journal.close();
	});
});

describe("goal state events", () => {
	it("journals each goal state change once, with a bounded objective", async () => {
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			subscribe(fn: (event: AgentSessionEvent) => void) {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
		} as unknown as AgentSession;
		const journal = new ObservationJournal("s1", { dir: null });
		const runs = createRunsObservation({
			journal,
			session: () => session,
			sessionId: () => "s1",
			approve: async () => "denied",
			interrupt: async () => ({ wasStreaming: false, stopped: [] }),
		});
		const detach = runs.attach();
		const objective = "o".repeat(5_000);
		const goal = (status: string, tokensUsed = 0) => ({ id: "g1", objective, status, tokensUsed });
		const fire = (status: string, tokensUsed = 0, reason?: string) =>
			listener?.({
				type: "goal_updated",
				goal: goal(status, tokensUsed),
				state: { enabled: status === "active", mode: "active", goal: goal(status, tokensUsed), reason },
			} as unknown as AgentSessionEvent);
		fire("active");
		fire("active", 500); // usage accounting only: not a state change
		fire("paused");
		fire("active");
		fire("complete", 900, "completed");
		fire("dropped");
		const page = await journal.events(0, 20, 0);
		const events = page.kind === "events" ? page.events : [];
		expect(events.map(event => event.type)).toEqual(["goal", "goal", "goal", "goal", "goal"]);
		const data = events.map(event => event.data as Record<string, unknown>);
		expect(data.map(d => d.state)).toEqual(["active", "paused", "active", "complete", "dropped"]);
		expect(data[3]).toMatchObject({ goalId: "g1", reason: "completed" });
		expect(data[0].objective).toMatchObject({ truncated: true, length: 5_000 });
		detach();
		journal.close();
	});
});
