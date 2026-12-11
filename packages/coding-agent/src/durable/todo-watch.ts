/**
 * Todo freshness for an unattended run. Reads the bot child's automation journal events and decides
 * when the bot finished a piece of work (a git commit, a ticked task card under `.omp/tasks`, a
 * subagent or job end) without updating its todo panel, so the supervisor can steer it to.
 *
 * A completion signal is stale when no `todos` event arrived since the previous signal (todos set
 * before the run's first signal don't count) and none follows it within the same batch of events
 * (the same step). Each signal steers at most once.
 */
import { isRecord } from "@oh-my-pi/pi-utils";

export type CompletionSignal = "commit" | "task_card" | "subagent_end" | "job_end";

export interface JournalEvent {
	type: string;
	data?: unknown;
	ids?: unknown;
}

/** Tools whose args name the file they change. */
const FILE_TOOLS: Record<string, true> = { write: true, edit: true, ast_edit: true, notebook: true };

function argsText(data: Record<string, unknown>): string | undefined {
	const args = isRecord(data.args) ? data.args.text : data.args;
	return typeof args === "string" ? args : undefined;
}

/** The completion signal an event carries; `toolArgs` maps tool call ids to their `tool_start` args. */
export function completionSignal(
	event: JournalEvent,
	toolArgs: ReadonlyMap<string, string>,
): CompletionSignal | undefined {
	if (event.type === "subagent_end") return "subagent_end";
	if (event.type === "job_end") return "job_end";
	if (event.type !== "tool_end") return undefined;
	const data = isRecord(event.data) ? event.data : {};
	if (data.status === "failed") return undefined;
	const callId = isRecord(event.ids) && typeof event.ids.toolCallId === "string" ? event.ids.toolCallId : undefined;
	const args = (callId ? toolArgs.get(callId) : undefined) ?? argsText(data) ?? "";
	const name = typeof data.name === "string" ? data.name : "";
	if (name === "bash" && /\bgit\b[^\n]*\bcommit\b/.test(args)) return "commit";
	if (FILE_TOOLS[name] && args.includes(".omp/tasks/")) return "task_card";
	return undefined;
}

export class TodoWatch {
	readonly #toolArgs = new Map<string, string>();
	/** A signal has been seen this run. */
	#signalled = false;
	/** A `todos` event arrived since the last signal. */
	#changed = false;
	/** The last signal in this batch is stale so far. */
	#pending: CompletionSignal | undefined;

	/** Feed one journal event, in order. */
	observe(event: JournalEvent): void {
		const data = isRecord(event.data) ? event.data : {};
		if (event.type === "tool_start") {
			const callId = isRecord(event.ids) ? event.ids.toolCallId : undefined;
			const args = argsText(data);
			if (typeof callId === "string" && args !== undefined) this.#toolArgs.set(callId, args);
			return;
		}
		if (event.type === "todos") {
			if (this.#signalled) this.#changed = true;
			this.#pending = undefined;
			return;
		}
		const signal = completionSignal(event, this.#toolArgs);
		if (!signal) return;
		if (event.type === "tool_end" && isRecord(event.ids) && typeof event.ids.toolCallId === "string")
			this.#toolArgs.delete(event.ids.toolCallId);
		if (!this.#changed) this.#pending = signal;
		this.#signalled = true;
		this.#changed = false;
	}

	/** End of a batch (the step): the stale signal to steer for, at most once. */
	flush(): CompletionSignal | undefined {
		const due = this.#pending;
		this.#pending = undefined;
		return due;
	}
}
