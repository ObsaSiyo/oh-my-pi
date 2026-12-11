/**
 * Extension hooks for runtime activity: subagents, background jobs and scheduled prompts.
 * Reads the same sources the TUI and the automation endpoint observe (subagent observers + agent
 * registry, the async job manager, the prompt scheduler) and emits only to registered handlers.
 */
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import { jobRow } from "../automation/observe-jobs-todos";
import { ownedSubagents, SUBAGENT_PROGRESS_INTERVAL_MS, type SubagentRow } from "../automation/observe-subagents";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import type { ScheduledPromptEvent } from "../session/scheduled-prompts";
import type { SessionObserverRegistry } from "../task/session-observer-registry";
import type { ExtensionRunner } from "./extensions/runner";
import type { ExtensionEvent } from "./extensions/types";
import type { SubagentEndEvent, SubagentEventIdentity } from "./hook-events";

/** How often the hooks check whether the session swapped its observers or job manager. */
const REBIND_INTERVAL_MS = 1_000;

type HookRunner = Pick<ExtensionRunner, "hasHandlers" | "emit">;

function fire(runner: HookRunner, event: ExtensionEvent): void {
	try {
		void Promise.resolve(runner.emit(event as never)).catch(() => {});
	} catch {
		// A handler error never reaches the session.
	}
}

function identity(id: string, { ref, observed }: SubagentRow): SubagentEventIdentity {
	const progress = observed?.progress;
	const description = progress?.description ?? observed?.description;
	return {
		subagentId: id,
		parentId: ref?.parentId ?? MAIN_AGENT_ID,
		agent: progress?.agent ?? observed?.agent ?? ref?.history?.agent ?? ref?.displayName ?? id,
		...(description ? { description } : {}),
	};
}

function endStatus(row: SubagentRow | undefined): SubagentEndEvent["status"] {
	const status = row?.observed?.status ?? row?.ref?.status;
	return status === "completed" || status === "failed" || status === "aborted" ? status : "unknown";
}

interface Tracked {
	lastEmit: number;
	progressAt?: number;
	timer?: NodeJS.Timeout;
}

export function attachRuntimeHooks(session: AgentSession, runner: HookRunner): () => void {
	// A subagent shares its parent's job manager (and may share its observers): each session reports
	// only what it owns, so one job or subagent is never announced twice.
	const ownId = session.getAgentId() ?? MAIN_AGENT_ID;
	const isRoot = ownId === MAIN_AGENT_ID;
	/** Root: the whole tree. A subagent session: only the subagents it spawned, never itself. */
	const ownsSubagent = (id: string, row: SubagentRow): boolean =>
		id !== ownId && (isRoot || row.ref?.parentId === ownId);

	// ---- subagents ----
	const tracked = new Map<string, Tracked>();
	const emitProgress = (id: string, entry: Tracked): void => {
		entry.timer = undefined;
		if (!runner.hasHandlers("subagent_progress")) return;
		const row = ownedSubagents(session).get(id);
		if (!row?.observed || row.observed.status !== "active") return;
		entry.lastEmit = Date.now();
		const progress = row.observed.progress;
		const metrics = row.ref?.history?.metrics;
		const contextTokens = progress?.contextTokens ?? metrics?.contextTokens;
		const contextWindow = progress?.contextWindow ?? metrics?.contextWindow;
		fire(runner, {
			type: "subagent_progress",
			...identity(id, row),
			status: progress?.status ?? "running",
			toolCount: progress?.toolCount ?? metrics?.tools,
			requests: progress?.requests ?? metrics?.requests,
			tokens: progress?.tokens ?? metrics?.tokens,
			cost: progress?.cost ?? metrics?.cost,
			contextPercent:
				contextTokens !== undefined && contextWindow
					? Math.round((contextTokens / contextWindow) * 100)
					: undefined,
			currentTool: progress?.currentTool,
			lastIntent: progress?.lastIntent,
		});
	};
	const emitEnd = (id: string, row: SubagentRow | undefined): void => {
		if (!runner.hasHandlers("subagent_end")) return;
		const progress = row?.observed?.progress;
		const metrics = row?.ref?.history?.metrics;
		fire(runner, {
			type: "subagent_end",
			...(row ? identity(id, row) : { subagentId: id, parentId: MAIN_AGENT_ID, agent: id }),
			status: endStatus(row),
			tokens: progress?.tokens ?? metrics?.tokens,
			cost: progress?.cost ?? row?.ref?.history?.directCost ?? metrics?.cost,
			durationMs: progress?.durationMs ?? metrics?.durationMs,
		});
	};
	const syncSubagents = (): void => {
		if (
			!runner.hasHandlers("subagent_start") &&
			!runner.hasHandlers("subagent_progress") &&
			!runner.hasHandlers("subagent_end") &&
			tracked.size === 0
		) {
			return;
		}
		const rows = ownedSubagents(session);
		const now = Date.now();
		for (const [id, row] of rows) {
			if (!ownsSubagent(id, row)) continue;
			const active = row.observed?.status === "active";
			const entry = tracked.get(id);
			if (!entry) {
				if (!active) continue;
				tracked.set(id, { lastEmit: now, progressAt: row.observed?.progressAt });
				if (runner.hasHandlers("subagent_start")) {
					const progress = row.observed?.progress;
					const sessionFile = row.ref?.sessionFile ?? row.observed?.sessionFile;
					fire(runner, {
						type: "subagent_start",
						...identity(id, row),
						...(progress?.task ? { task: progress.task } : {}),
						...(sessionFile ? { sessionFile } : {}),
					});
				}
			} else if (!active) {
				clearTimeout(entry.timer);
				tracked.delete(id);
				emitEnd(id, row);
			} else if (row.observed?.progressAt !== entry.progressAt) {
				entry.progressAt = row.observed?.progressAt;
				if (entry.timer) continue;
				const wait = entry.lastEmit + SUBAGENT_PROGRESS_INTERVAL_MS - now;
				if (wait <= 0) emitProgress(id, entry);
				else entry.timer = setTimeout(() => emitProgress(id, entry), wait);
			}
		}
		for (const [id, entry] of tracked) {
			if (rows.has(id)) continue;
			clearTimeout(entry.timer);
			tracked.delete(id);
			emitEnd(id, undefined);
		}
	};

	// ---- jobs ----
	const known = new Map<string, AsyncJob["status"]>();
	const syncJobs = (): void => {
		const wantStart = runner.hasHandlers("job_start");
		const wantEnd = runner.hasHandlers("job_end");
		for (const job of manager?.getAllJobs() ?? []) {
			if ((job.ownerId ?? MAIN_AGENT_ID) !== ownId) continue;
			const previous = known.get(job.id);
			if (previous === job.status) continue;
			known.set(job.id, job.status);
			const ids = { jobId: job.id, jobType: job.type, label: job.label };
			// A job first seen already finished (started and ended between two notifications) still
			// gets its `job_start` ahead of the `job_end`.
			if (previous === undefined && wantStart) fire(runner, { type: "job_start", ...ids });
			if (job.status !== "running" && wantEnd) {
				const row = jobRow(job);
				fire(runner, {
					type: "job_end",
					...ids,
					status: job.status,
					...(row.output ? { output: row.output } : {}),
					...(job.endTime !== undefined ? { durationMs: job.endTime - job.startTime } : {}),
				});
			}
		}
	};

	// ---- scheduler ----
	const onSchedule = (event: ScheduledPromptEvent): void => {
		const info = { id: event.prompt.id, text: event.prompt.text, dueAt: event.prompt.dueAt };
		if (event.kind === "added") {
			if (runner.hasHandlers("schedule_added")) fire(runner, { type: "schedule_added", ...info });
		} else if (event.kind === "delivered") {
			if (runner.hasHandlers("schedule_due")) fire(runner, { type: "schedule_due", ...info });
		} else if (runner.hasHandlers("schedule_dropped")) {
			fire(runner, { type: "schedule_dropped", ...info, reason: event.reason });
		}
	};
	const unsubscribeSchedule = session.scheduledPrompts.onEvent(onSchedule);

	// ---- binding ----
	let observers: SessionObserverRegistry | undefined;
	let manager: AsyncJobManagerApi | undefined;
	let unsubscribeObservers: (() => void) | undefined;
	let unsubscribeJobs: (() => void) | undefined;
	const bind = (): void => {
		if (session.subagentObservers !== observers) {
			unsubscribeObservers?.();
			observers = session.subagentObservers;
			unsubscribeObservers = observers?.onChange(syncSubagents);
			syncSubagents();
		}
		if (session.asyncJobManager !== manager) {
			unsubscribeJobs?.();
			manager = session.asyncJobManager;
			known.clear();
			// Jobs already finished when the hooks attach are not re-announced; running ones get their
			// `job_start` now so the `job_end` that follows is paired.
			const wantStart = runner.hasHandlers("job_start");
			for (const job of manager?.getAllJobs() ?? []) {
				if ((job.ownerId ?? MAIN_AGENT_ID) !== ownId) continue;
				known.set(job.id, job.status);
				if (job.status === "running" && wantStart) {
					fire(runner, { type: "job_start", jobId: job.id, jobType: job.type, label: job.label });
				}
			}
			unsubscribeJobs = manager?.onJobsChanged(syncJobs);
		}
	};
	const unsubscribeRegistry = AgentRegistry.global().onChange(syncSubagents);
	bind();
	const timer = setInterval(bind, REBIND_INTERVAL_MS);
	timer.unref?.();

	return () => {
		clearInterval(timer);
		unsubscribeSchedule();
		unsubscribeRegistry();
		unsubscribeObservers?.();
		unsubscribeJobs?.();
		for (const entry of tracked.values()) clearTimeout(entry.timer);
		tracked.clear();
	};
}
