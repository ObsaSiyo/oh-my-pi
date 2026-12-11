/**
 * Subagent observation: the rows the Subagents panel and task rows render, read from the agent registry and the
 * host's subagent observers (task progress), scoped to the current session's tree.
 */
import * as fs from "node:fs/promises";
import { readRpcSubagentTranscript } from "../modes/rpc/rpc-subagents";
import { type AgentCostSnapshot, aggregateCost } from "../modes/view-model/overlays/agent-hub-projection";
import { type AgentRef, AgentRegistry } from "../registry/agent-registry";
import { isSessionTreeRef } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import type { AutomationResult } from "./local-endpoint";
import { bounded } from "./observation";
import type { ObservationContext, ObservationModule } from "./observe-context";

/** Most subagents one `subagents` call lists. */
export const MAX_LISTED_SUBAGENTS = 200;
/** Minimum gap between two `subagent_progress` events of one subagent. */
export const SUBAGENT_PROGRESS_INTERVAL_MS = 1_000;
/** Transcript bytes one `subagent_messages` page reads (a single longer line is returned whole). */
export const MAX_TRANSCRIPT_PAGE_BYTES = 256 * 1024;
const MAX_TASK_CHARS = 2_000;
const MAX_LINE_CHARS = 500;
const MAX_OUTPUT_CHARS = 4_000;
const MAX_RECENT_TOOLS = 10;

/** One subagent of the session tree: its registry ref and/or the observer the Subagents panel renders. */
export interface SubagentRow {
	ref?: AgentRef;
	observed?: ObservableSession;
}

/** This session's subagent tree, keyed by id: registry refs plus file-less ones only the observers track. */
export function ownedSubagents(session: AgentSession): Map<string, SubagentRow> {
	const observers = session.subagentObservers;
	const rootFile = session.sessionFile;
	const rootId = session.sessionManager.getSessionId();
	const rows = new Map<string, SubagentRow>();
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind !== "sub") continue;
		const observed = observers?.getSession(ref.id);
		const refRootId = ref.history?.rootSessionId;
		const inTree =
			refRootId !== undefined
				? refRootId === rootId
				: ref.sessionFile
					? Boolean(rootFile) && isSessionTreeRef(ref, rootFile)
					: observed !== undefined;
		if (inTree) rows.set(ref.id, { ref, observed });
	}
	for (const observed of observers?.getSessions() ?? []) {
		if (observed.kind === "subagent" && !rows.has(observed.id) && !AgentRegistry.global().get(observed.id)) {
			rows.set(observed.id, { observed });
		}
	}
	return rows;
}

function rowStatus({ ref, observed }: SubagentRow): string {
	if (observed) return observed.status === "active" ? (observed.progress?.status ?? "running") : observed.status;
	return ref?.status ?? "unknown";
}

/** Spend reads of live subagent sessions, keyed by session (as the agent hub keeps them). */
const liveSpend = new WeakMap<object, AgentCostSnapshot>();

/**
 * A running or idle subagent's live tokens and cost, from its session by the agent hub's row policy;
 * undefined when it has no live session (finished rows carry history metrics instead).
 */
function liveUsage({ ref, observed }: SubagentRow): { tokens: number; cost: number } | undefined {
	if (!ref?.session) return undefined;
	const spend = aggregateCost({
		rows: [ref],
		observedById: observed ? new Map([[ref.id, observed]]) : new Map(),
		sessionCosts: liveSpend,
	});
	return { tokens: spend.tokens ?? 0, cost: spend.cost };
}

function describe(id: string, row: SubagentRow) {
	const { ref, observed } = row;
	const progress = observed?.progress;
	const metrics = ref?.history?.metrics;
	const live = progress?.tokens === undefined || progress?.cost === undefined ? liveUsage(row) : undefined;
	const contextTokens = progress?.contextTokens ?? metrics?.contextTokens;
	const contextWindow = progress?.contextWindow ?? metrics?.contextWindow;
	const description = progress?.description ?? observed?.description;
	return {
		id,
		parentId: ref?.parentId,
		parentToolCallId: observed?.parentToolCallId,
		agent: progress?.agent ?? observed?.agent ?? ref?.history?.agent ?? ref?.displayName ?? id,
		agentSource: progress?.agentSource,
		description: description ? bounded(description, MAX_LINE_CHARS) : undefined,
		task: progress?.task ? bounded(progress.task, MAX_TASK_CHARS) : undefined,
		assignment: progress?.assignment ? bounded(progress.assignment, MAX_TASK_CHARS) : undefined,
		status: rowStatus(row),
		stage: progress?.stage ? bounded(progress.stage, MAX_LINE_CHARS) : undefined,
		toolCount: progress?.toolCount ?? metrics?.tools,
		requests: progress?.requests ?? metrics?.requests,
		tokens: progress?.tokens ?? live?.tokens ?? metrics?.tokens,
		contextTokens,
		contextWindow,
		contextPercent:
			contextTokens !== undefined && contextWindow ? Math.round((contextTokens / contextWindow) * 100) : undefined,
		cost: progress?.cost ?? live?.cost ?? ref?.history?.directCost ?? metrics?.cost,
		aiu: ref?.history?.directAiu,
		durationMs: progress?.durationMs ?? metrics?.durationMs,
		currentTool: progress?.currentTool,
		lastIntent: progress?.lastIntent ? bounded(progress.lastIntent, MAX_LINE_CHARS) : undefined,
		recentTools: progress?.recentTools.slice(-MAX_RECENT_TOOLS).map(tool => ({
			tool: tool.tool,
			intent: tool.intent ? bounded(tool.intent, MAX_LINE_CHARS) : undefined,
			isError: tool.isError,
			endMs: tool.endMs,
		})),
		recentOutput: progress?.recentOutput.length
			? bounded(progress.recentOutput.join("\n"), MAX_OUTPUT_CHARS, "tail")
			: undefined,
		retry: progress?.retryState
			? {
					attempt: progress.retryState.attempt,
					maxAttempts: progress.retryState.maxAttempts,
					delayMs: progress.retryState.delayMs,
					error: bounded(progress.retryState.errorMessage, MAX_LINE_CHARS),
				}
			: undefined,
		sessionFile: ref?.sessionFile ?? observed?.sessionFile,
		links: { agent: `agent://${id}`, history: `history://${id}` },
	};
}

interface Tracked {
	lastEmit: number;
	progressAt?: number;
	timer?: NodeJS.Timeout;
}

export function createSubagentsObservation(ctx: ObservationContext): ObservationModule {
	const tracked = new Map<string, Tracked>();

	const emitProgress = (id: string, entry: Tracked): void => {
		entry.timer = undefined;
		const row = ownedSubagents(ctx.session()).get(id);
		if (!row) return;
		entry.lastEmit = Date.now();
		const { status, stage, toolCount, tokens, cost, currentTool, lastIntent, contextPercent } = describe(id, row);
		ctx.journal.emit(
			"subagent_progress",
			{ status, stage, toolCount, tokens, cost, contextPercent, currentTool, lastIntent },
			{ subagentId: id, parentId: row.ref?.parentId },
		);
	};

	const sync = (): void => {
		const rows = ownedSubagents(ctx.session());
		const now = Date.now();
		for (const [id, row] of rows) {
			const active = row.observed?.status === "active";
			const entry = tracked.get(id);
			const ids = { subagentId: id, parentId: row.ref?.parentId };
			if (!entry) {
				if (!active) continue;
				tracked.set(id, { lastEmit: now, progressAt: row.observed?.progressAt });
				ctx.journal.emit("subagent_start", describe(id, row), ids, { key: `subagent:${id}`, state: "open" });
			} else if (!active) {
				clearTimeout(entry.timer);
				tracked.delete(id);
				ctx.journal.emit("subagent_end", describe(id, row), ids, { key: `subagent:${id}`, state: "closed" });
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
			ctx.journal.emit(
				"subagent_end",
				{ status: "unknown" },
				{ subagentId: id },
				{ key: `subagent:${id}`, state: "closed" },
			);
		}
	};

	return {
		ops: {
			subagents: {
				handler: () => {
					const rows = [...ownedSubagents(ctx.session())];
					return {
						ok: true,
						value: {
							subagents: rows.slice(0, MAX_LISTED_SUBAGENTS).map(([id, row]) => describe(id, row)),
							truncated: rows.length > MAX_LISTED_SUBAGENTS,
						},
					};
				},
			},
			subagent_messages: {
				handler: async (args): Promise<AutomationResult<unknown>> => {
					const { subagentId, fromByte = 0 } = args;
					if (typeof subagentId !== "string" || !subagentId) {
						return { ok: false, error: "invalid_argument", message: "subagentId must be a non-empty string" };
					}
					if (typeof fromByte !== "number" || !Number.isInteger(fromByte) || fromByte < 0) {
						return { ok: false, error: "invalid_argument", message: "fromByte must be a non-negative integer" };
					}
					const row = ownedSubagents(ctx.session()).get(subagentId);
					const sessionFile = row?.ref?.sessionFile ?? row?.observed?.sessionFile;
					if (!sessionFile) {
						return {
							ok: false,
							error: "not_found",
							message: `No subagent ${subagentId} with a transcript in this session`,
						};
					}
					const page = await readRpcSubagentTranscript(sessionFile, fromByte, MAX_TRANSCRIPT_PAGE_BYTES);
					const size = await fs.stat(sessionFile).then(
						stat => stat.size,
						() => page.nextByte,
					);
					return {
						ok: true,
						value: {
							subagentId,
							fromByte: page.fromByte,
							nextByte: page.nextByte,
							reset: page.reset,
							messages: page.messages,
							more: page.nextByte < size,
						},
					};
				},
			},
		},
		status: () => {
			let running = 0;
			// Registry status too: an RPC host may have no observer for a running subagent.
			for (const row of ownedSubagents(ctx.session()).values()) if (rowStatus(row) === "running") running++;
			return { subagentsRunning: running };
		},
		attach: () => {
			const observers: SessionObserverRegistry | undefined = ctx.session().subagentObservers;
			const unsubscribe = observers?.onChange(sync);
			const unregistry = AgentRegistry.global().onChange(sync);
			sync();
			return () => {
				unsubscribe?.();
				unregistry();
				for (const entry of tracked.values()) clearTimeout(entry.timer);
				tracked.clear();
			};
		},
	};
}
