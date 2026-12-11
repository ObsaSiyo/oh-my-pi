/**
 * Activity surfaces (D13): one status row per bot (state, next wake, budget, last result), the
 * last result read from the bot-tagged automation journal.
 */
import { formatBudgetAmount } from "../budget/visibility";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { BudgetSnapshot } from "../budget/visibility";
import { nextCronFire } from "./routines";
import type { BotEvent, BotId, BotRecord, BotState, RoutineRecord, WakeRecord } from "./types";
import { type BotUsageTotals, botUsageTotals } from "./usage";

export interface SurfaceDeps {
	listBots(): Promise<BotRecord[]>;
	/** Pending wakes of a bot. */
	pendingWakes(botId: BotId): WakeRecord[] | Promise<WakeRecord[]>;
	readEvents(botId: BotId, limit: number): Promise<BotEvent[]>;
	budget(workflowId: string): Promise<BudgetSnapshot>;
	/** Next time-based routine fire of a bot, counted as its next wake. */
	nextRoutineFire?(botId: BotId): number | undefined | Promise<number | undefined>;
}

export interface StatusRow {
	id: BotId;
	name: string;
	state: BotState;
	nextWakeAt?: number;
	budget?: {
		workflowId: string;
		unit: string | null;
		ceiling: number;
		remaining: number;
		status: string;
	};
	lastResult?: { ts: number; data: Record<string, unknown> };
	/** Cumulative tokens and cost of the bot's runs in the scanned journal. */
	usage: BotUsageTotals;
}

/** How far back each bot's journal is scanned for its last `run_end` and usage totals. */
const JOURNAL_SCAN = 2000;

export async function statusRows(deps: SurfaceDeps): Promise<StatusRow[]> {
	const bots = await deps.listBots();
	return Promise.all(
		bots.map(async bot => {
			const events = await deps.readEvents(bot.id, JOURNAL_SCAN);
			const row: StatusRow = { id: bot.id, name: bot.name, state: bot.state, usage: botUsageTotals(events) };
			let next: number | undefined;
			for (const w of await deps.pendingWakes(bot.id))
				if (w.status === "pending" && (next === undefined || w.dueAt < next)) next = w.dueAt;
			const fire = await deps.nextRoutineFire?.(bot.id);
			if (fire !== undefined && (next === undefined || fire < next)) next = fire;
			if (next !== undefined) row.nextWakeAt = next;
			if (bot.workflowId) {
				const s = await deps.budget(bot.workflowId);
				row.budget = {
					workflowId: s.workflowId,
					unit: s.unit,
					ceiling: s.ceiling,
					remaining: s.remaining,
					status: s.status,
				};
			}
			for (let i = events.length - 1; i >= 0; i--) {
				if (events[i].type === "run_end") {
					row.lastResult = { ts: events[i].ts, data: events[i].data };
					break;
				}
			}
			return row;
		}),
	);
}

export function formatStatusRow(r: StatusRow): string {
	const parts = [r.name.padEnd(20), r.state.padEnd(16)];
	parts.push(`next: ${r.nextWakeAt ? new Date(r.nextWakeAt).toISOString() : "-"}`);
	parts.push(
		r.budget
			? `budget: ${formatBudgetAmount(r.budget.ceiling - r.budget.remaining, r.budget.unit)} / ${formatBudgetAmount(r.budget.ceiling, r.budget.unit)}`
			: "budget: -",
	);
	parts.push(`cost: $${r.usage.cost.toFixed(2)}`, `tokens: ${formatNumber(r.usage.total)}`);
	if (r.lastResult) parts.push(`last: ${JSON.stringify(r.lastResult.data).slice(0, 80)}`);
	return parts.join("  ");
}

/**
 * Earliest upcoming fire of the enabled time-based routines, after `now`. A cron routine fires at
 * its next match; an interval routine `everyMs` after its last fire (its latest routine wake), or
 * is skipped until it has fired once.
 */
export function nextRoutineFire(
	routines: readonly RoutineRecord[],
	wakes: readonly Pick<WakeRecord, "dueAt" | "source">[],
	now: number,
	tz?: string,
): number | undefined {
	let next: number | undefined;
	for (const routine of routines) {
		if (!routine.enabled) continue;
		const s = routine.schedule;
		let fire: number | undefined;
		if (s.kind === "cron") fire = nextCronFire(s.expr, now, tz);
		else if (s.kind === "interval") {
			let last: number | undefined;
			for (const w of wakes)
				if (w.source.kind === "routine" && w.source.ref === routine.id && (last === undefined || w.dueAt > last))
					last = w.dueAt;
			if (last !== undefined) fire = last + s.everyMs * Math.max(1, Math.ceil((now - last) / s.everyMs));
		}
		if (fire !== undefined && (next === undefined || fire < next)) next = fire;
	}
	return next;
}
