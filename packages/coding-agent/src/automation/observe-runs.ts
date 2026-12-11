/**
 * Run observation: the session's model runs, tool calls, assistant messages, queue,
 * retries, notices and compactions, fed into the journal from `AgentSession.subscribe`,
 * plus the `events` long-poll op. `status` reads the live session at call time.
 */
import { LOADED_BUILD_STAMP } from "./build-stamp";
import type { AgentSessionEvent } from "../session/agent-session-events";
import type { SessionStats } from "../session/agent-session-types";
import type { AutomationResult } from "./local-endpoint";
import { bounded, MAX_EVENTS_PER_POLL, MAX_WAIT_MS } from "./observation";
import type { ObservationContext, ObservationModule } from "./observe-context";

const MAX_ARGS = 2_000;
const MAX_OUTPUT = 8_000;
const MAX_MESSAGE = 4_000;
const MAX_OBJECTIVE = 500;
const MAX_QUEUE_ITEMS = 50;
const MAX_QUEUE_TEXT = 500;

export interface RunsObservation extends ObservationModule {
	currentRunId(): string | undefined;
}

interface ActiveTool {
	name: string;
	toolCallId: string;
	args: string;
	output: string;
}

function text(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

/** Text of a message's `content` (string or text/output blocks). */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return text(content);
	let out = "";
	for (const block of content) {
		if (block && typeof block === "object" && "text" in block && typeof block.text === "string") out += block.text;
	}
	return out;
}

function queueList(items: readonly string[]): { items: string[]; total: number; truncated: boolean } {
	const shown = items.slice(0, MAX_QUEUE_ITEMS).map(item => bounded(item, MAX_QUEUE_TEXT).text);
	return {
		items: shown,
		total: items.length,
		truncated: items.length > MAX_QUEUE_ITEMS || shown.some((s, i) => s.length !== items[i].length),
	};
}

function intArg(
	args: Record<string, unknown>,
	name: string,
	fallback: number,
	max: number,
): number | AutomationResult<never> {
	const value = args[name];
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		return { ok: false, error: "invalid_argument", message: `${name} must be an integer >= 0` };
	}
	return Math.min(value, max);
}

export function createRunsObservation(ctx: ObservationContext): RunsObservation {
	const { journal } = ctx;
	let runId: string | undefined;
	let startedAt: number | undefined;
	let before: SessionStats | undefined;
	let retry: { attempt: number; maxAttempts: number; delayMs: number } | undefined;
	let activeTool: ActiveTool | undefined;
	let lastAssistant: string | undefined;
	let runSessionId: string | undefined;
	// Session each open tool call started in; an end arriving after a switch was already closed as interrupted.
	const toolSessions = new Map<string, string>();

	const clearRun = (): void => {
		runId = undefined;
		runSessionId = undefined;
		startedAt = undefined;
		before = undefined;
		retry = undefined;
		activeTool = undefined;
	};
	// A session switch closes the open run in the journal (as interrupted); forget it here too.
	const dropStale = (): void => {
		if (runId && (journal.sessionId !== runSessionId || !journal.openKeys().includes(`run:${runId}`))) clearRun();
	};

	/** Last journalled goal state; usage accounting re-emits `goal_updated` without a state change. */
	let goalKey: string | undefined;
	const onEvent = (event: AgentSessionEvent): void => {
		// A run the journal already closed as interrupted must not be closed again by its late end.
		if (event.type === "agent_start" || event.type === "agent_end") dropStale();
		const ids = runId ? { runId } : undefined;
		switch (event.type) {
			case "agent_start": {
				if (runId) return;
				runId = crypto.randomUUID();
				runSessionId = journal.sessionId;
				startedAt = Date.now();
				before = ctx.session().getSessionStats();
				journal.emit("run_start", { startedAt }, { runId }, { key: `run:${runId}`, state: "open" });
				return;
			}
			case "agent_end": {
				if (!runId) return;
				const last = [...event.messages].reverse().find(m => m.role === "assistant");
				const stop = last && "stopReason" in last ? last.stopReason : undefined;
				const status = stop === "aborted" ? "cancelled" : stop === "error" ? "failed" : "completed";
				const after = ctx.session().getSessionStats();
				const tokens: Record<string, number> = {};
				for (const key of Object.keys(after.tokens) as (keyof SessionStats["tokens"])[]) {
					tokens[key] = after.tokens[key] - (before?.tokens[key] ?? 0);
				}
				const error =
					status === "failed" && last && "errorMessage" in last && last.errorMessage
						? bounded(last.errorMessage, MAX_MESSAGE)
						: undefined;
				journal.emit(
					"run_end",
					{
						status,
						error,
						durationMs: Date.now() - (startedAt ?? Date.now()),
						tokens,
						cost: after.cost - (before?.cost ?? 0),
					},
					{ runId },
					{ key: `run:${runId}`, state: "closed" },
				);
				clearRun();
				return;
			}
			case "tool_execution_start": {
				const args = text(event.args);
				activeTool = { name: event.toolName, toolCallId: event.toolCallId, args, output: "" };
				toolSessions.set(event.toolCallId, journal.sessionId);
				journal.emit(
					"tool_start",
					{ name: event.toolName, args: bounded(args, MAX_ARGS) },
					{ ...ids, toolCallId: event.toolCallId },
					{ key: `tool:${event.toolCallId}`, state: "open" },
				);
				return;
			}
			case "tool_execution_update": {
				if (activeTool?.toolCallId === event.toolCallId) {
					activeTool.output = contentText(event.partialResult?.content ?? event.partialResult);
				}
				return;
			}
			case "tool_execution_end": {
				const output = contentText(event.result?.content ?? event.result);
				if (activeTool?.toolCallId === event.toolCallId) activeTool = undefined;
				const startedIn = toolSessions.get(event.toolCallId);
				toolSessions.delete(event.toolCallId);
				if (startedIn !== undefined && startedIn !== journal.sessionId) return;
				journal.emit(
					"tool_end",
					{
						name: event.toolName,
						status: event.isError ? "failed" : "completed",
						output: bounded(output, MAX_OUTPUT, "tail"),
					},
					{ ...ids, toolCallId: event.toolCallId },
					{ key: `tool:${event.toolCallId}`, state: "closed" },
				);
				return;
			}
			case "message_end": {
				if (event.message.role !== "assistant") return;
				lastAssistant = contentText(event.message.content);
				journal.emit("message", { role: "assistant", text: bounded(lastAssistant, MAX_MESSAGE) }, ids);
				return;
			}
			case "queue_update":
				journal.emit(
					"queue",
					{
						steering: queueList(event.steering),
						followUp: queueList(event.followUp),
						liveSteered: event.liveSteered,
					},
					ids,
				);
				return;
			case "auto_retry_start":
				retry = { attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs };
				journal.emit("retry", { phase: "start", ...retry, error: bounded(event.errorMessage, MAX_MESSAGE) }, ids);
				return;
			case "auto_retry_end":
				retry = undefined;
				journal.emit(
					"retry",
					{
						phase: "end",
						success: event.success,
						attempt: event.attempt,
						error: event.finalError ? bounded(event.finalError, MAX_MESSAGE) : undefined,
					},
					ids,
				);
				return;
			case "retry_fallback_applied":
				journal.emit(
					"retry",
					{
						phase: "fallback",
						from: event.from,
						to: event.to,
						role: event.role,
						reason: event.reason === undefined ? undefined : bounded(event.reason, MAX_MESSAGE),
					},
					ids,
				);
				return;
			case "retry_fallback_succeeded":
				journal.emit("retry", { phase: "fallback_succeeded", model: event.model, role: event.role }, ids);
				return;
			case "notice":
				journal.emit(
					"notice",
					{ level: event.level, message: bounded(event.message, MAX_MESSAGE), source: event.source },
					ids,
				);
				return;
			case "auto_compaction_start":
				journal.emit("compaction", { phase: "start", auto: true, reason: event.reason, action: event.action }, ids);
				return;
			case "auto_compaction_end":
				journal.emit(
					"compaction",
					{
						phase: "end",
						auto: true,
						action: event.action,
						aborted: event.aborted,
						skipped: event.skipped,
						willRetry: event.willRetry,
						error: event.errorMessage ? bounded(event.errorMessage, MAX_MESSAGE) : undefined,
					},
					ids,
				);
				return;
			case "manual_compaction_start":
				journal.emit("compaction", { phase: "start", auto: false, mode: event.mode }, ids);
				return;
			case "manual_compaction_end":
				journal.emit(
					"compaction",
					{
						phase: "end",
						auto: false,
						aborted: event.aborted,
						skipped: event.skipped,
						error: event.errorMessage ? bounded(event.errorMessage, MAX_MESSAGE) : undefined,
					},
					ids,
				);
				return;
			case "model_changed": {
				const model = ctx.session().model;
				journal.emit("model_change", { provider: model?.provider, model: model?.id }, ids);
				return;
			}
			case "goal_updated": {
				const goal = event.goal;
				const key = goal ? `${goal.id}:${goal.status}` : undefined;
				if (key === goalKey) return;
				goalKey = key;
				journal.emit(
					"goal",
					goal
						? {
								state: goal.status,
								goalId: goal.id,
								objective: bounded(goal.objective, MAX_OBJECTIVE),
								reason: event.state?.reason,
							}
						: { state: "cleared" },
				);
				return;
			}
		}
	};

	return {
		currentRunId: () => runId,
		attach: () => ctx.session().subscribe(onEvent),
		status: () => {
			dropStale();
			const session = ctx.session();
			const queue = session.getQueuedMessages();
			const state = session.isCompacting
				? "compacting"
				: session.isRetrying
					? "retrying"
					: session.isStreaming || runId
						? "streaming"
						: "idle";
			return {
				turn: { state, runId, startedAt, retry },
				activeTool: activeTool && {
					name: activeTool.name,
					toolCallId: activeTool.toolCallId,
					args: bounded(activeTool.args, MAX_ARGS),
					output: bounded(activeTool.output, MAX_OUTPUT, "tail"),
				},
				queue: { steering: queueList(queue.steering), followUp: queueList(queue.followUp) },
				lastAssistant: lastAssistant === undefined ? undefined : bounded(lastAssistant, MAX_MESSAGE),
				context: session.getContextUsage(),
				stats: session.getSessionStats(),
				model: session.model?.id,
				build: LOADED_BUILD_STAMP,
			};
		},
		ops: {
			events: {
				handler: async args => {
					const after = intArg(args, "after", 0, Number.MAX_SAFE_INTEGER);
					if (typeof after !== "number") return after;
					const limit = intArg(args, "limit", MAX_EVENTS_PER_POLL, MAX_EVENTS_PER_POLL);
					if (typeof limit !== "number") return limit;
					const waitMs = intArg(args, "waitMs", 0, MAX_WAIT_MS);
					if (typeof waitMs !== "number") return waitMs;
					const result = await journal.events(after, limit, waitMs);
					if (result.kind === "expired") {
						return { ok: true, value: { expired: true, sequence: result.sequence, floor: result.floor } };
					}
					const { kind: _kind, ...value } = result;
					return { ok: true, value };
				},
			},
		},
	};
}
