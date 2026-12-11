/**
 * Background jobs, the todo list and agent-to-agent (IRC) messages, read from the live session:
 * jobs from `session.asyncJobManager` (what `/jobs` and `proc://` show), todos from
 * `session.getTodoPhases()` (the todo HUD), IRC from the session's `irc_message` events.
 */
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEvent } from "../session/agent-session-events";
import type { TodoPhase } from "../tools/details/todo";
import type { ObservationContext, ObservationModule } from "./observe-context";
import { bounded } from "./observation";

/** Characters of a job's newest output kept in a row. */
export const JOB_OUTPUT_TAIL_CHARS = 4_000;
/** Job rows returned per `jobs` call, newest first. */
export const MAX_JOB_ROWS = 200;
/** Characters kept of each todo content/details string. */
export const TODO_TEXT_CHARS = 500;
/** Todo notes kept per task. */
const MAX_TODO_NOTES = 20;
/** Characters kept of a job's label and intent. */
export const JOB_LABEL_CHARS = 500;
/** Todo tasks returned across all phases. */
export const MAX_TODO_TASKS = 500;
/** Characters kept of an IRC message body. */
export const IRC_TEXT_CHARS = 2_000;
/** How often attach() checks whether the host switched to another session. */
const REBIND_INTERVAL_MS = 1_000;

export interface JobRow {
	id: string;
	type: AsyncJob["type"];
	status: AsyncJob["status"];
	label: string;
	intent?: string;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	ownerId?: string;
	agentId?: string;
	/** Newest output: the running job's progress, else its result or error. */
	output: string;
	outputTruncated: boolean;
	outputLength: number;
}

/** One job as the automation endpoint and RPC `get_jobs` report it. */
export function jobRow(job: AsyncJob): JobRow {
	const tail = bounded(
		(job.status === "running" ? job.progressText : (job.errorText ?? job.resultText)) ?? "",
		JOB_OUTPUT_TAIL_CHARS,
		"tail",
	);
	const pid = job.process?.pids()[0];
	return {
		id: job.id,
		type: job.type,
		status: job.status,
		label: bounded(job.label, JOB_LABEL_CHARS).text,
		...(job.intent ? { intent: bounded(job.intent, JOB_LABEL_CHARS).text } : {}),
		...(pid !== undefined ? { pid } : {}),
		startedAt: job.startTime,
		...(job.endTime !== undefined ? { endedAt: job.endTime } : {}),
		...(job.ownerId ? { ownerId: job.ownerId } : {}),
		...(job.agentId ? { agentId: job.agentId } : {}),
		output: tail.text,
		outputTruncated: tail.truncated,
		outputLength: tail.length,
	};
}

/** Every visible job row, newest first, capped at {@link MAX_JOB_ROWS}. */
export function jobRows(manager: AsyncJobManagerApi | undefined): {
	jobs: JobRow[];
	total: number;
	truncated: boolean;
} {
	const all = manager?.getAllJobs() ?? [];
	const jobs = all
		.toSorted((a, b) => b.startTime - a.startTime)
		.slice(0, MAX_JOB_ROWS)
		.map(jobRow);
	return { jobs, total: all.length, truncated: all.length > jobs.length };
}

function boundedTodos(phases: TodoPhase[]): { phases: TodoPhase[]; truncated: boolean; totalTasks: number } {
	let budget = MAX_TODO_TASKS;
	let truncated = false;
	let totalTasks = 0;
	const out: TodoPhase[] = [];
	for (const phase of phases) {
		totalTasks += phase.tasks.length;
		const tasks = phase.tasks.slice(0, Math.max(0, budget));
		budget -= tasks.length;
		if (tasks.length < phase.tasks.length) truncated = true;
		const name = bounded(phase.name, TODO_TEXT_CHARS);
		if (name.truncated) truncated = true;
		out.push({
			name: name.text,
			tasks: tasks.map(task => {
				const content = bounded(task.content, TODO_TEXT_CHARS);
				const details = task.details === undefined ? undefined : bounded(task.details, TODO_TEXT_CHARS);
				if (content.truncated || details?.truncated) truncated = true;
				const notes = task.notes?.slice(0, MAX_TODO_NOTES).map(note => bounded(note, TODO_TEXT_CHARS));
				if (task.notes && (task.notes.length > MAX_TODO_NOTES || notes?.some(note => note.truncated))) {
					truncated = true;
				}
				return {
					content: content.text,
					status: task.status,
					...(details ? { details: details.text } : {}),
					...(notes ? { notes: notes.map(note => note.text) } : {}),
				};
			}),
		});
	}
	return { phases: out, truncated, totalTasks };
}

function todoCounts(phases: TodoPhase[]): { open: number; done: number; phases: number } {
	let open = 0;
	let done = 0;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status === "completed") done++;
			else if (task.status === "pending" || task.status === "in_progress") open++;
		}
	}
	return { open, done, phases: phases.length };
}

export function createJobsTodosObservation(ctx: ObservationContext): ObservationModule {
	return {
		ops: {
			jobs: {
				handler: () => {
					const session = ctx.session();
					return {
						ok: true,
						value: {
							...jobRows(session.asyncJobManager),
							// The TUI's "N background jobs still running" count.
							waitingOn: session.getAsyncJobSnapshot()?.running.length ?? 0,
						},
					};
				},
			},
			todos: {
				handler: () => ({ ok: true, value: boundedTodos(ctx.session().getTodoPhases()) }),
			},
			job_cancel: {
				session: true,
				handler: args => {
					const id = args.id;
					if (typeof id !== "string" || !id)
						return { ok: false, error: "invalid_argument", message: "id is required" };
					const session = ctx.session();
					const job = session.asyncJobManager?.getJob(id);
					if (!job || job.foreground) return { ok: false, error: "not_found", message: `No job ${id}` };
					const wasStatus = job.status;
					return { ok: true, value: { cancelled: session.cancelAsyncJob(id), wasStatus } };
				},
			},
		},
		status: () => {
			const session = ctx.session();
			return {
				jobs: {
					running: session.asyncJobManager?.getRunningJobs().length ?? 0,
					waitingOn: session.getAsyncJobSnapshot()?.running.length ?? 0,
				},
				todos: todoCounts(session.getTodoPhases()),
			};
		},
		attach: () => {
			const known = new Map<string, AsyncJob["status"]>();
			let session: AgentSession | undefined;
			let manager: AsyncJobManagerApi | undefined;
			let todosKey = "";
			let unsubscribeJobs: (() => void) | undefined;
			let unsubscribeSession: (() => void) | undefined;

			const syncJobs = () => {
				for (const job of manager?.getAllJobs() ?? []) {
					const previous = known.get(job.id);
					if (previous === job.status) continue;
					known.set(job.id, job.status);
					const ids = { jobId: job.id, ...(job.agentId ? { subagentId: job.agentId } : {}) };
					if (previous === undefined) {
						ctx.journal.emit(
							"job_start",
							{
								id: job.id,
								type: job.type,
								label: bounded(job.label, JOB_LABEL_CHARS).text,
								ownerId: job.ownerId,
								startedAt: job.startTime,
							},
							ids,
							{ key: `job:${job.id}`, state: "open" },
						);
					}
					if (job.status !== "running") {
						const row = jobRow(job);
						ctx.journal.emit(
							"job_end",
							{
								id: job.id,
								status: job.status,
								endedAt: job.endTime,
								output: row.output,
								outputTruncated: row.outputTruncated,
								outputLength: row.outputLength,
							},
							ids,
							{ key: `job:${job.id}`, state: "closed" },
						);
					}
				}
			};
			const syncTodos = () => {
				const phases = session?.getTodoPhases() ?? [];
				const key = JSON.stringify(phases);
				if (key === todosKey) return;
				todosKey = key;
				ctx.journal.emit("todos", { ...boundedTodos(phases), counts: todoCounts(phases) });
			};
			const onEvent = (event: AgentSessionEvent) => {
				if (event.type === "irc_message") {
					const details = (event.message.details ?? {}) as Record<string, unknown>;
					const body = details.message ?? details.body;
					const text = bounded(typeof body === "string" ? body : "", IRC_TEXT_CHARS);
					ctx.journal.emit("irc", {
						from: details.from,
						to: typeof details.to === "string" ? details.to : MAIN_AGENT_ID,
						...(typeof details.replyTo === "string" ? { replyTo: details.replyTo } : {}),
						text: text.text,
						truncated: text.truncated,
						length: text.length,
					});
				} else if (
					event.type === "tool_execution_end" ||
					event.type === "todo_auto_clear" ||
					event.type === "turn_end" ||
					event.type === "agent_end"
				) {
					syncTodos();
				}
			};
			const bind = () => {
				const current = ctx.session();
				if (current !== session) {
					unsubscribeSession?.();
					session = current;
					unsubscribeSession = current.subscribe(onEvent);
					todosKey = JSON.stringify(current.getTodoPhases());
				}
				if (current.asyncJobManager !== manager) {
					unsubscribeJobs?.();
					manager = current.asyncJobManager;
					known.clear();
					// Jobs already in the manager when observation starts are not re-announced.
					for (const job of manager?.getAllJobs() ?? []) known.set(job.id, job.status);
					unsubscribeJobs = manager?.onJobsChanged(syncJobs);
				}
				syncTodos();
			};
			bind();
			const timer = setInterval(bind, REBIND_INTERVAL_MS);
			timer.unref?.();
			return () => {
				clearInterval(timer);
				unsubscribeJobs?.();
				unsubscribeSession?.();
			};
		},
	};
}
