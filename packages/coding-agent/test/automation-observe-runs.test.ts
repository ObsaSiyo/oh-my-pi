import { afterEach, describe, expect, test } from "bun:test";
import { ObservationJournal } from "../src/automation/observation";
import type { ObservationContext } from "../src/automation/observe-context";
import { createRunsObservation } from "../src/automation/observe-runs";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent } from "../src/session/agent-session-events";

function stats(input: number, output: number, cost: number): { tokens: Record<string, number>; cost: number } {
	return {
		tokens: { input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: input + output },
		cost,
	};
}

function setup(ringSize?: number) {
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	let current = stats(0, 0, 0);
	const session = {
		subscribe(fn: (event: AgentSessionEvent) => void) {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		getSessionStats: () => current,
		getQueuedMessages: () => ({ steering: [], followUp: ["next"], liveSteered: 0 }),
		getContextUsage: () => undefined,
		isStreaming: false,
		isCompacting: false,
		isRetrying: false,
		model: undefined,
	} as unknown as AgentSession;
	const journal = new ObservationJournal("s1", { dir: null, ringSize });
	const ctx: ObservationContext = {
		journal,
		session: () => session,
		sessionId: () => "s1",
		approve: async () => "denied",
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
	};
	const runs = createRunsObservation(ctx);
	const detach = runs.attach();
	const fire = (event: unknown) => listener?.(event as AgentSessionEvent);
	const setStats = (next: { tokens: Record<string, number>; cost: number }) => {
		current = next;
	};
	return { runs, journal, fire, setStats, detach };
}

let journals: ObservationJournal[] = [];
afterEach(() => {
	for (const j of journals) j.close();
	journals = [];
});

describe("runs observation", () => {
	test("pairs run start/end with usage and cost delta", async () => {
		const { runs, journal, fire, setStats } = setup();
		journals.push(journal);
		setStats(stats(10, 5, 1));
		fire({ type: "agent_start" });
		const runId = runs.currentRunId();
		expect(runId).toBeString();
		expect((runs.status!().turn as { state: string }).state).toBe("streaming");
		setStats(stats(30, 15, 1.5));
		fire({
			type: "agent_end",
			messages: [{ role: "assistant", content: [], stopReason: "aborted" }],
		});
		expect(runs.currentRunId()).toBeUndefined();
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		const [start, end] = result.events;
		expect(start.type).toBe("run_start");
		expect(start.lifecycle).toEqual({ key: `run:${runId}`, state: "open" });
		expect(end.type).toBe("run_end");
		expect(end.ids?.runId).toBe(runId);
		expect(end.lifecycle).toEqual({ key: `run:${runId}`, state: "closed" });
		const data = end.data as {
			status: string;
			tokens: { input: number; output: number; total: number };
			cost: number;
		};
		expect(data.status).toBe("cancelled");
		expect(data.tokens).toMatchObject({ input: 20, output: 10, total: 30 });
		expect(data.cost).toBeCloseTo(0.5);
		expect(journal.openKeys()).toEqual([]);
	});

	test("bounds tool args and keeps output tail", async () => {
		const { runs, journal, fire } = setup();
		journals.push(journal);
		fire({ type: "agent_start" });
		fire({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "x".repeat(5000) } });
		const active = runs.status!().activeTool as { args: { truncated: boolean; text: string } };
		expect(active.args.truncated).toBe(true);
		const output = `${"a".repeat(9000)}END`;
		fire({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: { content: [{ type: "text", text: output }] },
		});
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		const start = result.events.find(e => e.type === "tool_start")!;
		const end = result.events.find(e => e.type === "tool_end")!;
		expect(start.ids?.toolCallId).toBe("t1");
		expect((start.data as { args: { truncated: boolean; text: string } }).args.text.length).toBeLessThanOrEqual(2000);
		const out = (end.data as { output: { text: string; truncated: boolean; length: number } }).output;
		expect(out.truncated).toBe(true);
		expect(out.length).toBe(output.length);
		expect(out.text.endsWith("END")).toBe(true);
		expect(out.text.length).toBeLessThanOrEqual(8000);
		expect(end.lifecycle).toEqual({ key: "tool:t1", state: "closed" });
	});

	test("session switch drops the interrupted run so the next run is journalled", async () => {
		const { runs, journal, fire } = setup();
		journals.push(journal);
		fire({ type: "agent_start" });
		fire({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		const stale = runs.currentRunId();
		journal.switchSession("s2");
		expect(runs.status!().activeTool).toBeUndefined();
		fire({ type: "agent_start" });
		const fresh = runs.currentRunId();
		expect(fresh).toBeString();
		expect(fresh).not.toBe(stale);
		expect(journal.openKeys()).toEqual([`run:${fresh}`]);
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		const starts = result.events.filter(e => e.type === "run_start");
		expect(starts.at(-1)?.sessionId).toBe("s2");
	});

	test("a run interrupted by a session switch is not closed a second time when it ends", async () => {
		const { journal, fire } = setup();
		journals.push(journal);
		fire({ type: "agent_start" });
		journal.switchSession("s2");
		fire({ type: "agent_end", messages: [] });
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		expect(result.events.map(e => e.type)).toEqual(["run_start", "interrupted", "session_switched"]);
	});

	test("a tool call interrupted by a session switch is not closed a second time when it ends", async () => {
		const { journal, fire } = setup();
		journals.push(journal);
		fire({ type: "agent_start" });
		fire({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		journal.switchSession("s2");
		fire({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: "ok" });
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		expect(result.events.filter(e => e.type === "tool_end")).toEqual([]);
	});

	test("bounds the retry fallback reason", async () => {
		const { journal, fire } = setup();
		journals.push(journal);
		fire({ type: "retry_fallback_applied", from: "a", to: "b", role: "default", reason: "r".repeat(100_000) });
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expected events");
		expect(JSON.stringify(result.events[0]?.data).length).toBeLessThan(10_000);
	});

	test("events long-poll wakes on emit", async () => {
		const { runs, journal, fire } = setup();
		journals.push(journal);
		const pending = runs.ops.events.handler({ after: journal.sequence, waitMs: 5000 });
		fire({ type: "notice", level: "info", message: "hi" });
		const result = (await pending) as { ok: true; value: { events: { type: string }[] } };
		expect(result.ok).toBe(true);
		expect(result.value.events.map(e => e.type)).toEqual(["notice"]);
	});

	test("expired cursor and invalid args", async () => {
		const { runs, journal, fire } = setup(2);
		journals.push(journal);
		for (let i = 0; i < 5; i++) fire({ type: "notice", level: "info", message: `n${i}` });
		const result = (await runs.ops.events.handler({ after: 0 })) as {
			ok: true;
			value: { expired: boolean; floor: number };
		};
		expect(result.ok).toBe(true);
		expect(result.value.expired).toBe(true);
		expect(result.value.floor).toBeGreaterThan(0);
		expect(await runs.ops.events.handler({ after: -1 })).toMatchObject({ ok: false, error: "invalid_argument" });
		expect(await runs.ops.events.handler({ limit: 1.5 })).toMatchObject({ ok: false, error: "invalid_argument" });
	});
});
