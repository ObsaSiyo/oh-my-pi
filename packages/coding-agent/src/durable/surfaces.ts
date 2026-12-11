/**
 * Activity surfaces (D13): one status row per bot (state, next wake, budget, last result) and a follow view
 * merging the tail of every bot's journal in time order, keyed by bot.
 */
import type { BudgetSnapshot } from "../budget/visibility";
import { nextCronFire } from "./routines";
import type { BotEvent, BotId, BotRecord, BotState, RoutineRecord, WakeRecord } from "./types";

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
	budget?: { workflowId: string; unit: string | null; ceiling: number; remaining: number; status: string };
	lastResult?: { ts: number; data: Record<string, unknown> };
}

/** How far back each bot's journal is scanned for its last `run_end`. */
const LAST_RESULT_SCAN = 200;

export async function statusRows(deps: SurfaceDeps): Promise<StatusRow[]> {
	const bots = await deps.listBots();
	return Promise.all(
		bots.map(async bot => {
			const row: StatusRow = { id: bot.id, name: bot.name, state: bot.state };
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
			const events = await deps.readEvents(bot.id, LAST_RESULT_SCAN);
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

/** The last `limit` events per bot, merged oldest→newest (stable on ties by bot order). */
export async function followEvents(
	deps: SurfaceDeps,
	opts: { limit?: number; bots?: BotId[] } = {},
): Promise<BotEvent[]> {
	const limit = opts.limit ?? 50;
	const bots = opts.bots ?? (await deps.listBots()).map(b => b.id);
	const perBot = await Promise.all(bots.map(id => deps.readEvents(id, limit)));
	return perBot
		.flatMap((events, b) => events.map((event, i) => ({ event, b, i })))
		.sort((x, y) => x.event.ts - y.event.ts || x.b - y.b || x.i - y.i)
		.map(x => x.event);
}

export function formatEvent(e: BotEvent, names: Map<BotId, string>): string {
	const preview = JSON.stringify(e.data);
	return `${new Date(e.ts).toISOString()} [${names.get(e.botId) ?? e.botId}] ${e.type} ${preview.length > 160 ? `${preview.slice(0, 157)}...` : preview}`;
}

export function formatStatusRow(r: StatusRow): string {
	const parts = [r.name.padEnd(20), r.state.padEnd(16)];
	parts.push(`next: ${r.nextWakeAt ? new Date(r.nextWakeAt).toISOString() : "-"}`);
	parts.push(
		r.budget ? `budget: ${r.budget.remaining}/${r.budget.ceiling} ${r.budget.unit ?? ""}`.trim() : "budget: -",
	);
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
