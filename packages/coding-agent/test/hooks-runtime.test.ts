import { describe, expect, it, vi } from "bun:test";
import type { AsyncJob } from "../src/async/job-manager";
import type { ExtensionEvent } from "../src/extensibility/extensions/types";
import { attachRuntimeHooks } from "../src/extensibility/runtime-hooks";
import type { AgentSession } from "../src/session/agent-session";
import { PromptScheduler, type ScheduledPromptsEntryData } from "../src/session/scheduled-prompts";
import type { ObservableSession } from "../src/task/session-observer-registry";

function setup(
	initialJobs: AsyncJob[] = [],
	shared?: { jobs: AsyncJob[]; listeners: Set<() => void> },
	agentId?: string,
) {
	const events: ExtensionEvent[] = [];
	const runner = { hasHandlers: () => true, emit: async (e: ExtensionEvent) => void events.push(e) };
	const subs = new Map<string, ObservableSession>();
	const obsListeners = new Set<() => void>();
	const observers = {
		getSession: (id: string) => subs.get(id),
		getSessions: () => [...subs.values()],
		onChange: (cb: () => void) => {
			obsListeners.add(cb);
			return () => obsListeners.delete(cb);
		},
	};
	const jobs: AsyncJob[] = shared?.jobs ?? [...initialJobs];
	const jobListeners = shared?.listeners ?? new Set<() => void>();
	const manager = {
		getAllJobs: () => jobs,
		onJobsChanged: (cb: () => void) => {
			jobListeners.add(cb);
			return () => jobListeners.delete(cb);
		},
	};
	let persisted: ScheduledPromptsEntryData | undefined;
	let onDelivered = () => {};
	const delivered = new Promise<void>(resolve => {
		onDelivered = resolve;
	});
	const scheduler = new PromptScheduler({
		entries: () => [],
		persist: data => {
			persisted = data;
		},
		deliver: async () => {
			queueMicrotask(onDelivered);
			return "done";
		},
		clock: { now: () => 100, setTimer: fire => (queueMicrotask(fire), () => {}) },
	});
	const session = {
		sessionFile: undefined,
		getAgentId: () => agentId,
		sessionManager: { getSessionId: () => "root" },
		subagentObservers: observers,
		asyncJobManager: manager,
		scheduledPrompts: scheduler,
	} as unknown as AgentSession;
	const detach = attachRuntimeHooks(session, runner as never);
	return {
		events,
		detach,
		shared: { jobs, listeners: jobListeners },
		scheduler,
		delivered,
		persisted: () => persisted,
		setSub: (s: ObservableSession) => {
			subs.set(s.id, s);
			for (const l of obsListeners) l();
		},
		addJob: (j: Partial<AsyncJob>) => {
			jobs.push(j as AsyncJob);
			for (const l of jobListeners) l();
		},
		changeJobs: () => {
			for (const l of jobListeners) l();
		},
	};
}

describe("runtime hooks", () => {
	it("emits subagent start, throttled progress and end", async () => {
		const t = setup();
		const sub: ObservableSession = {
			id: "S1",
			kind: "subagent",
			label: "S1",
			agent: "task",
			status: "active",
			lastUpdate: 0,
			progressAt: 1,
		};
		t.setSub(sub);
		t.setSub({ ...sub, progressAt: 2 });
		t.setSub({ ...sub, progressAt: 3 });
		t.setSub({ ...sub, status: "completed" });
		const types = t.events.map(e => e.type);
		expect(types).toEqual(["subagent_start", "subagent_end"]);
		expect(t.events[0]).toMatchObject({ subagentId: "S1", parentId: "Main", agent: "task" });
		expect(t.events[1]).toMatchObject({ status: "completed" });
		t.detach();
	});

	it("emits trailing progress at most once per interval", async () => {
		vi.useFakeTimers();
		const t = setup();
		const sub: ObservableSession = { id: "S2", kind: "subagent", label: "S2", status: "active", lastUpdate: 0 };
		t.setSub(sub);
		t.setSub({ ...sub, progressAt: 1 });
		t.setSub({ ...sub, progressAt: 2 });
		vi.advanceTimersByTime(1_100);
		expect(t.events.filter(e => e.type === "subagent_progress")).toHaveLength(1);
		t.detach();
		vi.useRealTimers();
	});

	it("emits job start and end with output tail", () => {
		const t = setup();
		const job = { id: "J1", type: "bash", status: "running", label: "ls", startTime: 10 } as AsyncJob;
		t.addJob(job);
		Object.assign(job, { status: "completed", endTime: 30, resultText: "x".repeat(5000) });
		t.changeJobs();
		expect(t.events[0]).toEqual({ type: "job_start", jobId: "J1", jobType: "bash", label: "ls" });
		const end = t.events[1] as Extract<ExtensionEvent, { type: "job_end" }>;
		expect(end).toMatchObject({ type: "job_end", status: "completed", durationMs: 20 });
		expect(end.output!.length).toBeLessThanOrEqual(4000);
		t.detach();
	});

	it("pairs job_end with job_start for a job first seen finished", () => {
		const t = setup();
		t.addJob({ id: "J2", type: "bash", status: "failed", label: "x", startTime: 1, endTime: 2 });
		expect(t.events.map(e => e.type)).toEqual(["job_start", "job_end"]);
		t.detach();
	});

	it("announces jobs running at attach and skips finished ones", () => {
		const running = { id: "R", type: "task", status: "running", label: "r", startTime: 1 } as AsyncJob;
		const done = { id: "D", type: "bash", status: "completed", label: "d", startTime: 1, endTime: 2 } as AsyncJob;
		const t = setup([running, done]);
		expect(t.events).toEqual([{ type: "job_start", jobId: "R", jobType: "task", label: "r" }]);
		Object.assign(running, { status: "completed", endTime: 5 });
		t.changeJobs();
		expect(t.events.map(e => e.type)).toEqual(["job_start", "job_end"]);
		expect(t.events[1]).toMatchObject({ jobId: "R", status: "completed" });
		t.detach();
	});

	it("reports a shared job manager's jobs only in the owning session", () => {
		const root = setup();
		const sub = setup([], root.shared, "Sub1");
		root.addJob({ id: "T", type: "task", status: "running", label: "t", startTime: 1, ownerId: "Main" });
		root.addJob({ id: "S", type: "bash", status: "running", label: "s", startTime: 1, ownerId: "Sub1" });
		expect(root.events.map(e => (e as { jobId: string }).jobId)).toEqual(["T"]);
		expect(sub.events.map(e => (e as { jobId: string }).jobId)).toEqual(["S"]);
		root.detach();
		sub.detach();
	});

	it("does not re-report subagents in a subagent session sharing the observers", () => {
		const t = setup([], undefined, "Sub1");
		t.setSub({ id: "Sub1", kind: "subagent", label: "Sub1", status: "active", lastUpdate: 0 });
		t.setSub({ id: "Sib", kind: "subagent", label: "Sib", status: "active", lastUpdate: 0 });
		expect(t.events).toEqual([]);
		t.detach();
	});

	it("emits schedule added, dropped and due", async () => {
		const t = setup();
		const a = t.scheduler.add("one", 5);
		t.scheduler.add("two", 6);
		t.scheduler.cancel(a.id);
		t.scheduler.start();
		await t.delivered;
		await Promise.resolve();
		expect(t.events.map(e => e.type)).toEqual([
			"schedule_added",
			"schedule_added",
			"schedule_dropped",
			"schedule_due",
		]);
		expect(t.events[2]).toMatchObject({ id: a.id, text: "one", reason: "cancelled" });
		expect(t.events[3]).toMatchObject({ text: "two", dueAt: 6 });
		expect(t.persisted()?.prompts).toEqual([]);
		t.detach();
	});
});
