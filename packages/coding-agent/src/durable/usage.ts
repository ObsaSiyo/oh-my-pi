/**
 * Bot run usage: tokens and cost of one run (recorded on `run_end` from the bot session's own
 * stats), and per-bot totals and run history derived from the bot's journal.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { BotEvent } from "./types";

export interface RunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Every token the provider billed (input + output + cache + reasoning). */
	total: number;
	/** USD. */
	cost: number;
}

export interface BotUsageTotals extends RunUsage {
	/** Runs that recorded usage. */
	runs: number;
}

export interface RunHistoryEntry {
	wakeId?: string;
	startedAt?: number;
	endedAt: number;
	status: string;
	error?: string;
	usage?: RunUsage;
	/** Consecutive endpoint `retry` entries folded into this one. */
	count?: number;
	/** The run in flight (`endedAt` is the read time). */
	live?: boolean;
}

export const ZERO_USAGE: RunUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Cumulative usage of a session tree from a `get_session_stats` reply (or `status.observation.stats`):
 * the session's own usage (which includes completed `task` results) plus whatever its subagent tree
 * spent beyond those results, as the status line totals own + max(tree, task results). Subagent tokens
 * beyond the task results add to `total` only; the input/output/cache split is the session's.
 */
export function usageFromStats(stats: unknown): RunUsage | undefined {
	if (!isRecord(stats) || !isRecord(stats.tokens)) return undefined;
	const t = stats.tokens;
	const tree = isRecord(stats.subagentTree) ? stats.subagentTree : undefined;
	const tasks = isRecord(stats.taskResults) ? stats.taskResults : undefined;
	return {
		input: num(t.input),
		output: num(t.output),
		cacheRead: num(t.cacheRead),
		cacheWrite: num(t.cacheWrite),
		total: num(t.total) + Math.max(0, num(tree?.tokens) - num(tasks?.tokens)),
		cost: num(stats.cost) + Math.max(0, num(tree?.cost) - num(tasks?.cost)),
	};
}

/** A recorded `usage` object (journal data), or undefined when absent or malformed. */
export function readUsage(value: unknown): RunUsage | undefined {
	if (!isRecord(value)) return undefined;
	return {
		input: num(value.input),
		output: num(value.output),
		cacheRead: num(value.cacheRead),
		cacheWrite: num(value.cacheWrite),
		total: num(value.total),
		cost: num(value.cost),
	};
}

/** `end − start`, floored at zero (a compaction or session swap never yields negative spend). */
export function usageDelta(end: RunUsage, start: RunUsage = ZERO_USAGE): RunUsage {
	return {
		input: Math.max(0, end.input - start.input),
		output: Math.max(0, end.output - start.output),
		cacheRead: Math.max(0, end.cacheRead - start.cacheRead),
		cacheWrite: Math.max(0, end.cacheWrite - start.cacheWrite),
		total: Math.max(0, end.total - start.total),
		cost: Math.max(0, end.cost - start.cost),
	};
}

/** Cumulative usage of a bot: the sum of every journaled `run_end.usage`. */
export function botUsageTotals(events: readonly BotEvent[]): BotUsageTotals {
	const totals: BotUsageTotals = { ...ZERO_USAGE, runs: 0 };
	for (const event of events) {
		if (event.type !== "run_end") continue;
		const usage = readUsage(event.data.usage);
		if (!usage) continue;
		totals.runs++;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
		totals.total += usage.total;
		totals.cost += usage.cost;
	}
	return totals;
}

/**
 * Runs newest first (at most `limit`), each `run_end` paired with its `run_start` by wake id;
 * consecutive `retry` ends fold into the newest with a `count`.
 */
export function runHistory(events: readonly BotEvent[], limit = 20): RunHistoryEntry[] {
	const starts = new Map<string, number>();
	const out: RunHistoryEntry[] = [];
	for (const event of events) {
		const wakeId = typeof event.data.wakeId === "string" ? event.data.wakeId : undefined;
		if (event.type === "run_start" && wakeId) starts.set(wakeId, event.ts);
		else if (event.type === "run_end" || event.type === "interrupted") {
			const prev = out[out.length - 1];
			if (event.data.status === "retry" && prev?.status === "retry") {
				const count = (prev.count ?? 1) + 1;
				out[out.length - 1] = {
					...prev,
					endedAt: event.ts,
					count,
					...(typeof event.data.error === "string" ? { error: event.data.error } : {}),
				};
				continue;
			}
			out.push({
				...(wakeId ? { wakeId } : {}),
				...(wakeId && starts.has(wakeId) ? { startedAt: starts.get(wakeId) } : {}),
				endedAt: event.ts,
				status: event.type === "interrupted" ? "interrupted" : String(event.data.status ?? "completed"),
				...(typeof event.data.error === "string" ? { error: event.data.error } : {}),
				...(readUsage(event.data.usage) ? { usage: readUsage(event.data.usage) } : {}),
			});
		}
	}
	return out.reverse().slice(0, limit);
}

/** `$0.42 / $5.00`: spent against a USD ceiling. */
export function formatBudgetPair(spent: number, ceiling: number): string {
	return `$${spent.toFixed(2)} / $${ceiling.toFixed(2)}`;
}
