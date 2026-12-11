import { describe, expect, it } from "bun:test";
import type { AsyncJob, AsyncJobManagerApi } from "../src/async/job-manager";
import type { ObservationContext } from "../src/automation/observe-context";
import {
	createJobsTodosObservation,
	JOB_OUTPUT_TAIL_CHARS,
	TODO_TEXT_CHARS,
} from "../src/automation/observe-jobs-todos";
import { ObservationJournal } from "../src/automation/observation";
import type { AgentSession } from "../src/session/agent-session";
import type { TodoPhase } from "../src/tools/details/todo";

function job(id: string, status: AsyncJob["status"], extra: Partial<AsyncJob> = {}): AsyncJob {
	return { id, type: "bash", status, label: `cmd ${id}`, startTime: 1, ...extra } as AsyncJob;
}

function setup(jobs: AsyncJob[], phases: TodoPhase[] = [], ownRunning = 0) {
	const journal = new ObservationJournal("s1", { dir: null });
	const listeners = new Set<() => void>();
	const cancelled: string[] = [];
	const manager = {
		getAllJobs: () => jobs.filter(j => !j.foreground),
		getRunningJobs: () => jobs.filter(j => !j.foreground && j.status === "running"),
		getJob: (id: string) => jobs.find(j => j.id === id),
		onJobsChanged: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as unknown as AsyncJobManagerApi;
	const session = {
		asyncJobManager: manager,
		getAsyncJobSnapshot: () => ({ running: Array.from({ length: ownRunning }), recent: [] }),
		getTodoPhases: () => phases,
		cancelAsyncJob: (id: string) => {
			cancelled.push(id);
			return true;
		},
		subscribe: () => () => {},
	} as unknown as AgentSession;
	const ctx: ObservationContext = {
		journal,
		session: () => session,
		sessionId: () => "s1",
		approve: async () => "ok",
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
	};
	const changed = () => {
		for (const listener of listeners) listener();
	};
	return { journal, module: createJobsTodosObservation(ctx), cancelled, changed };
}

describe("jobs/todos observation", () => {
	it("lists job rows with a bounded output tail and the TUI's running count", async () => {
		const { module } = setup(
			[
				job("a", "running", { progressText: "x".repeat(5_000) + "END", ownerId: "Main", startTime: 2 }),
				job("b", "completed", { resultText: "ok", endTime: 9 }),
				job("c", "running", { foreground: true }),
			],
			[],
			1,
		);
		const result = await module.ops.jobs.handler({});
		if (!result.ok) throw new Error(result.message);
		const value = result.value as { jobs: Record<string, unknown>[]; waitingOn: number };
		expect(value.waitingOn).toBe(1);
		expect(value.jobs.map(j => j.id)).toEqual(["a", "b"]);
		expect(value.jobs[0]).toMatchObject({
			status: "running",
			ownerId: "Main",
			outputTruncated: true,
			outputLength: 5_003,
		});
		expect((value.jobs[0].output as string).length).toBe(JOB_OUTPUT_TAIL_CHARS);
		expect((value.jobs[0].output as string).endsWith("END")).toBe(true);
		expect(value.jobs[1]).toMatchObject({ status: "completed", output: "ok", endedAt: 9 });
		expect(module.status?.()).toEqual({
			jobs: { running: 1, waitingOn: 1 },
			todos: { open: 0, done: 0, phases: 0 },
		});
	});

	it("bounds todo text and counts open/done", async () => {
		const phases: TodoPhase[] = [
			{
				name: "P",
				tasks: [
					{ content: "y".repeat(800), status: "pending" },
					{ content: "done", status: "completed" },
				],
			},
		];
		const { module } = setup([], phases);
		const result = await module.ops.todos.handler({});
		if (!result.ok) throw new Error(result.message);
		const value = result.value as { phases: TodoPhase[]; truncated: boolean };
		expect(value.truncated).toBe(true);
		expect(value.phases[0].tasks[0].content.length).toBe(TODO_TEXT_CHARS);
		expect(module.status?.()).toMatchObject({ todos: { open: 1, done: 1, phases: 1 } });
	});

	it("flags todos truncated when only a phase name or notes were cut", async () => {
		for (const phase of [
			{ name: "n".repeat(800), tasks: [{ content: "a", status: "pending" }] },
			{ name: "P", tasks: [{ content: "a", status: "pending", notes: Array.from({ length: 30 }, () => "n") }] },
			{ name: "P", tasks: [{ content: "a", status: "pending", notes: ["n".repeat(800)] }] },
		] as TodoPhase[]) {
			const { module } = setup([], [phase]);
			const result = await module.ops.todos.handler({});
			if (!result.ok) throw new Error(result.message);
			const value = result.value as { truncated: boolean };
			expect(value.truncated).toBe(true);
		}
	});

	it("bounds the job label in rows and job_start events", async () => {
		const jobs: AsyncJob[] = [];
		const { journal, module, changed } = setup(jobs);
		const detach = module.attach();
		jobs.push(job("j1", "running", { label: "L".repeat(100_000) }));
		changed();
		detach();
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expired");
		const start = result.events.find(e => e.type === "job_start");
		expect(JSON.stringify(start?.data).length).toBeLessThan(10_000);
		const rows = await module.ops.jobs.handler({});
		if (!rows.ok) throw new Error(rows.message);
		expect(JSON.stringify(rows.value).length).toBeLessThan(10_000);
	});

	it("job_cancel reports not_found for unknown ids and cancels known ones", async () => {
		const { module, cancelled } = setup([job("a", "running")]);
		expect(module.ops.job_cancel.session).toBe(true);
		expect(await module.ops.job_cancel.handler({ id: "nope" })).toMatchObject({ ok: false, error: "not_found" });
		expect(await module.ops.job_cancel.handler({ id: "a" })).toEqual({
			ok: true,
			value: { cancelled: true, wasStatus: "running" },
		});
		expect(cancelled).toEqual(["a"]);
	});

	it("journals job start and end as a lifecycle", async () => {
		const jobs = [job("old", "running")];
		const { journal, module, changed } = setup(jobs);
		const detach = module.attach();
		jobs.push(job("j1", "running"));
		changed();
		jobs[1].status = "failed";
		jobs[1].errorText = "boom";
		changed();
		changed();
		detach();
		const result = await journal.events(0, 100, 0);
		if (result.kind !== "events") throw new Error("expired");
		const jobEvents = result.events.filter(e => e.type.startsWith("job_"));
		expect(jobEvents.map(e => [e.type, e.ids?.jobId, e.lifecycle?.state])).toEqual([
			["job_start", "j1", "open"],
			["job_end", "j1", "closed"],
		]);
		expect(jobEvents[1].data).toMatchObject({ status: "failed", output: "boom" });
	});
});
