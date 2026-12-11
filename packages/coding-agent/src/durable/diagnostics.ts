/**
 * Journal-derived diagnostics for a Durable bot: the warning line's items, the skills the bot read
 * (`skill://` reads), the tool still running, and the specs it touched. Pure over the bot's events.
 */
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import type { BotEvent, BotState } from "./types";

/** `3m`, `45s`: coarse age for warnings. */
function coarse(ms: number): string {
	return ms < 60_000
		? `${Math.floor(Math.max(0, ms) / 1000)}s`
		: ms < 3_600_000
			? `${Math.round(ms / 60_000)}m`
			: formatDuration(ms);
}

/** A run with no journal event for this long reads as silent. */
export const SILENT_MS = 10 * 60_000;
/** A tool running longer than this is flagged. */
export const LONG_TOOL_MS = 5 * 60_000;

const CHECKS: Array<{ re: RegExp; label: string }> = [
	{ re: /\bbun\s+(?:run\s+)?test\b/, label: "tests" },
	{ re: /\bcheck:types\b|\bbun\s+(?:run\s+)?check\b/, label: "types" },
	{ re: /\boxlint\b/, label: "lint" },
];

function argsText(data: Record<string, unknown>): string {
	const a = isRecord(data.args) ? data.args.text : data.args;
	return typeof a === "string" ? a : "";
}

/** A tool's command or path out of its journaled args (JSON `{command}` or plain text). */
export function argsPreview(raw: string): string {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isRecord(parsed)) {
			for (const key of ["command", "cmd", "path", "file", "pattern", "query", "url"]) {
				const v = parsed[key];
				if (typeof v === "string" && v) return v;
			}
		}
	} catch {
		// Plain text.
	}
	return raw;
}

const callId = (e: BotEvent): string | undefined =>
	typeof e.ids?.toolCallId === "string" ? e.ids.toolCallId : undefined;

/** Index of the current run's `run_start`, or -1. */
export function runStartIndex(events: readonly BotEvent[]): number {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].type === "run_start") return i;
		if (events[i].type === "run_end" || events[i].type === "interrupted") return -1;
	}
	return -1;
}

/** The tool started and not yet ended in this run, with how long it has run. */
export function openTool(
	events: readonly BotEvent[],
	runStart: number,
	now: number,
): { name: string; args: string; elapsedMs: number } | undefined {
	const ended = new Set<string>();
	for (let i = events.length - 1; i > runStart; i--) {
		const e = events[i];
		const type = e.type as string;
		const id = callId(e);
		if (type === "tool_end" && id) ended.add(id);
		else if (type === "tool_start" && typeof e.data.name === "string" && (!id || !ended.has(id)))
			return { name: e.data.name, args: argsPreview(argsText(e.data)), elapsedMs: now - e.ts };
	}
	return undefined;
}

/** Skill names read through `skill://<name>` anywhere in the events. */
export function skillsRead(events: readonly BotEvent[]): string[] {
	const seen = new Set<string>();
	for (const e of events) {
		if ((e.type as string) !== "tool_start") continue;
		for (const m of argsText(e.data).matchAll(/skill:\/\/([A-Za-z0-9._-]+)/g)) seen.add(m[1]);
	}
	return [...seen];
}

/** Spec files (`.omp/spec/features/*.md`) the bot read or wrote this run, newest last. */
export function specsTouched(events: readonly BotEvent[], runStart: number): string[] {
	const seen: string[] = [];
	for (let i = Math.max(0, runStart); i < events.length; i++) {
		if ((events[i].type as string) !== "tool_start") continue;
		for (const m of argsText(events[i].data).matchAll(/[^\s"'`()<>]*\.omp\/spec\/features\/[^\s"'`()<>\\]+\.md/g))
			if (!seen.includes(m[0])) seen.push(m[0]);
	}
	return seen;
}

/** Whether a message ends on a question or an options list. */
export function endsWithQuestion(text: string | undefined): boolean {
	if (!text) return false;
	const tail = text.trim().slice(-400);
	if (/\?\s*$/.test(tail)) return true;
	return /\?/.test(tail) && /(?:\n\s*(?:[-*]|\d+[.)]|[A-Da-d][.)])\s+[^\n]+){2,}\s*$/.test(tail);
}

export interface DiagnoseInput {
	events: readonly BotEvent[];
	now: number;
	state: BotState;
	pausedReason?: string;
	running: boolean;
	/** Required skills of the bot record. */
	requiredSkills: readonly string[];
	/** The child's build stamp and the installed one; both needed to compare. */
	childBuild?: string;
	installedBuild?: string;
	/** A live host was expected but did not answer. */
	endpointDown?: boolean;
	/** The latest message text (live host), else read from the journal. */
	lastMessage?: string;
}

/** The warning line's items, in the documented order. */
export function diagnose(input: DiagnoseInput): string[] {
	const { events, now } = input;
	const out: string[] = [];
	const start = runStartIndex(events);
	if (input.childBuild && input.installedBuild && input.childBuild !== input.installedBuild) out.push("old build");
	if (input.running) {
		const last = events.length > 0 ? events[events.length - 1].ts : undefined;
		if (last !== undefined && now - last >= SILENT_MS) out.push(`silent ${coarse(now - last)}`);
		const tool = openTool(events, start, now);
		if (tool && tool.elapsedMs >= LONG_TOOL_MS) out.push(`${tool.name} running ${coarse(tool.elapsedMs)}`);
	}
	// Asked a question: the latest message of the run, or the last run's summary.
	let message = input.lastMessage;
	if (message === undefined) {
		for (let i = events.length - 1; i >= 0 && message === undefined; i--) {
			const e = events[i];
			if ((e.type as string) === "message") {
				const t = isRecord(e.data.text) ? e.data.text.text : e.data.text;
				if (typeof t === "string") message = t;
			} else if (e.type === "run_end" && typeof e.data.summary === "string") message = e.data.summary;
		}
	}
	if (endsWithQuestion(message)) out.push("asked a question");
	// Last checks: the newest ended run of each check command.
	const pending = new Map<string, string>();
	const verdict = new Map<string, { failed: boolean; at: number; output: string }>();
	for (const e of events) {
		const type = e.type as string;
		const id = callId(e);
		if (type === "tool_start" && id && e.data.name === "bash") pending.set(id, argsText(e.data));
		else if (type === "tool_end" && id && e.data.name === "bash") {
			const cmd = pending.get(id) ?? "";
			const check = CHECKS.find(c => c.re.test(cmd));
			if (check) {
				const o = isRecord(e.data.output) ? e.data.output.text : e.data.output;
				verdict.set(check.label, {
					failed: e.data.status === "failed",
					at: e.ts,
					output: typeof o === "string" ? o : "",
				});
			}
		}
	}
	for (const [label, v] of verdict) {
		if (!v.failed) continue;
		const n = v.output.match(/(\d+)\s+fail/i)?.[1];
		out.push(`${label} ✘${n ? ` ${n} failing` : ""} (${coarse(now - v.at)} ago)`);
	}
	// Errors and retries in this run.
	let errors = 0;
	let retries = 0;
	for (let i = Math.max(0, start + 1); i < events.length; i++) {
		const type = events[i].type as string;
		const cmd = pending.get(callId(events[i]) ?? "") ?? "";
		if (type === "tool_end" && events[i].data.status === "failed" && !CHECKS.some(c => c.re.test(cmd))) errors++;
		else if (type === "retry") retries++;
	}
	if (input.running && errors > 0) out.push(`${errors} tool error${errors === 1 ? "" : "s"}`);
	if (input.running && retries > 0) out.push(`${retries} retr${retries === 1 ? "y" : "ies"}`);
	// Required skills not read.
	const read = new Set(skillsRead(events));
	if (input.running)
		for (const skill of input.requiredSkills) if (!read.has(skill)) out.push(`skill ${skill} not loaded`);
	// Waiting.
	if (input.state === "waiting_approval") out.push("waiting: approval");
	else if (input.state === "paused" && input.pausedReason?.startsWith("budget")) out.push("waiting: budget");
	if (input.running && input.endpointDown) out.push("waiting: endpoint");
	return out;
}
