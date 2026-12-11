/**
 * Routines (D6): interval, 5-field cron or event-trigger schedules that enqueue wakes.
 *
 * Per bot, `<bot dir>/routines/routines.json` holds the records plus a fire cursor per
 * routine and opaque trigger state (file stamp, git sha). Creating a routine needs an
 * approved inbox item; pause, resume and delete are plain ops.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getInboxItem } from "./inbox";
import type { BotId, RoutineRecord, WakeRecord } from "./types";
import { applyCatchUp, DEFAULT_CATCH_UP_MAX, type JournalFn, type WakeQueue } from "./wakes";

export const MAX_ROUTINES_PER_BOT = 50;
/** Fires older than this at check time count as missed during downtime. */
export const DEFAULT_GRACE_MS = 60_000;
/** Hard cap on fire times enumerated in one catch-up pass. */
const MAX_ENUMERATED_FIRES = 1000;

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

export interface CronSpec {
	minute: Set<number>;
	hour: Set<number>;
	dom: Set<number>;
	month: Set<number>;
	dow: Set<number>;
	domRestricted: boolean;
	dowRestricted: boolean;
}

const CRON_FIELDS: Array<[name: string, min: number, max: number]> = [
	["minute", 0, 59],
	["hour", 0, 23],
	["day of month", 1, 31],
	["month", 1, 12],
	["day of week", 0, 7],
];

function parseField(text: string, [name, min, max]: [string, number, number]): Set<number> {
	const out = new Set<number>();
	for (const part of text.split(",")) {
		const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
		if (!m) throw new Error(`Invalid cron ${name}: ${part}`);
		const step = m[4] === undefined ? 1 : Number(m[4]);
		let lo = min;
		let hi = max;
		if (m[1] !== "*") {
			lo = Number(m[2]);
			hi = m[3] === undefined ? (m[4] === undefined ? lo : max) : Number(m[3]);
		}
		if (step < 1 || lo < min || hi > max || lo > hi) throw new Error(`Invalid cron ${name}: ${part}`);
		for (let v = lo; v <= hi; v += step) out.add(v);
	}
	return out;
}

export function parseCron(expr: string): CronSpec {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) throw new Error(`Cron needs 5 fields: ${expr}`);
	const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, CRON_FIELDS[i]));
	if (dow.has(7)) dow.add(0);
	return {
		minute,
		hour,
		dom,
		month,
		dow,
		domRestricted: parts[2] !== "*",
		dowRestricted: parts[4] !== "*",
	};
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localFields(t: number, tz: string | undefined) {
	const key = tz ?? "";
	let fmt = formatters.get(key);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hourCycle: "h23",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			weekday: "short",
		});
		formatters.set(key, fmt);
	}
	const f = { month: 0, day: 0, hour: 0, minute: 0, weekday: 0 };
	for (const p of fmt.formatToParts(t)) {
		if (p.type === "weekday") f.weekday = WEEKDAYS[p.value];
		else if (p.type in f) f[p.type as "month"] = Number(p.value);
	}
	return f;
}

const MINUTE = 60_000;
/** Search horizon: long enough for Feb 29 on a leap year. */
const CRON_HORIZON_MS = 5 * 366 * 24 * 60 * MINUTE;

/**
 * First minute strictly after `after` matching `expr` in time zone `tz` (default: local).
 * Steps in absolute time and reads wall-clock fields at each step, so DST gaps are skipped
 * and repeated wall times are not looped on.
 */
export function nextCronFire(expr: string | CronSpec, after: number, tz?: string): number | undefined {
	const spec = typeof expr === "string" ? parseCron(expr) : expr;
	let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
	const end = after + CRON_HORIZON_MS;
	while (t <= end) {
		const f = localFields(t, tz);
		const domOk = spec.dom.has(f.day);
		const dowOk = spec.dow.has(f.weekday);
		const dayOk =
			spec.domRestricted && spec.dowRestricted
				? domOk || dowOk
				: (!spec.domRestricted || domOk) && (!spec.dowRestricted || dowOk);
		if (!spec.month.has(f.month) || !dayOk || !spec.hour.has(f.hour)) {
			// skip to the next wall-clock hour (time-zone offsets are whole minutes)
			t += (60 - f.minute) * MINUTE;
			continue;
		}
		if (spec.minute.has(f.minute)) {
			// fall-back repeats an hour of wall time; an hour-restricted schedule fires on the first pass only
			const before = spec.hour.size < 24 ? localFields(t - 60 * MINUTE, tz) : undefined;
			if (!before || before.hour !== f.hour || before.minute !== f.minute) return t;
		}
		t += MINUTE;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Routine store
// ---------------------------------------------------------------------------

export type RoutineInput = Pick<RoutineRecord, "name" | "schedule" | "prompt"> &
	Partial<Pick<RoutineRecord, "goal" | "allowedEffects" | "perRunBudget" | "catchUp" | "catchUpMax">>;

interface RoutineFile {
	routines: RoutineRecord[];
	/** Last fire time accounted for, per routine id. */
	cursors: Record<string, number>;
	/** Opaque trigger state per routine id. */
	triggerState: Record<string, string>;
}

export interface RoutineStoreOptions {
	/** `<config root>/bots`. */
	root: string;
	queue: WakeQueue;
	now?: () => number;
	/** Time zone for cron schedules (default: local). */
	tz?: string;
	maxRoutines?: number;
	graceMs?: number;
	journal?: JournalFn;
	/** Whether `approvalId` is an approved inbox item for `botId`. Defaults to the inbox. */
	isApproved?: (botId: BotId, approvalId: string) => Promise<boolean>;
}

export class RoutineLimitError extends Error {
	constructor(limit: number) {
		super(`Routine limit reached (${limit} per bot)`);
		this.name = "RoutineLimitError";
	}
}

export class RoutineStore {
	readonly root: string;
	readonly queue: WakeQueue;
	#now: () => number;
	#tz?: string;
	#max: number;
	#grace: number;
	#isApproved: (botId: BotId, approvalId: string) => Promise<boolean>;

	constructor(opts: RoutineStoreOptions) {
		this.root = opts.root;
		this.queue = opts.queue;
		this.#now = opts.now ?? Date.now;
		this.#tz = opts.tz;
		this.#max = opts.maxRoutines ?? MAX_ROUTINES_PER_BOT;
		this.#grace = opts.graceMs ?? DEFAULT_GRACE_MS;
		this.#isApproved =
			opts.isApproved ??
			(async (botId, approvalId) => {
				const item = await getInboxItem(approvalId, { root: opts.root });
				return item?.botId === botId && item.status === "approved";
			});
	}

	#file(botId: BotId): string {
		return path.join(this.root, botId, "routines", "routines.json");
	}

	#read(botId: BotId): RoutineFile {
		try {
			return JSON.parse(fs.readFileSync(this.#file(botId), "utf8")) as RoutineFile;
		} catch {
			return { routines: [], cursors: {}, triggerState: {} };
		}
	}

	#write(botId: BotId, data: RoutineFile): void {
		const file = this.#file(botId);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	}

	#bots(): BotId[] {
		try {
			return fs.readdirSync(this.root).filter(b => fs.existsSync(this.#file(b)));
		} catch {
			return [];
		}
	}

	#locate(idOrName: string, botId?: BotId): { botId: BotId; data: RoutineFile; routine: RoutineRecord } {
		for (const b of botId ? [botId] : this.#bots()) {
			const data = this.#read(b);
			const routine = data.routines.find(r => r.id === idOrName || (botId !== undefined && r.name === idOrName));
			if (routine) return { botId: b, data, routine };
		}
		throw new Error(`Unknown routine: ${idOrName}`);
	}

	/**
	 * `approval`: an approved inbox item id, or `{ decidedBy }` for a decision that needs no item
	 * (the owner at the CLI, or a fully autonomous bot's auto-review).
	 */
	async createRoutine(
		botId: BotId,
		input: RoutineInput,
		approval: string | { decidedBy: string },
	): Promise<RoutineRecord> {
		const approvalId = typeof approval === "string" ? approval : undefined;
		if (input.schedule.kind === "cron") parseCron(input.schedule.expr);
		if (input.schedule.kind === "interval" && !(input.schedule.everyMs >= MINUTE)) {
			throw new Error("Interval must be at least one minute");
		}
		const data = this.#read(botId);
		if (data.routines.length >= this.#max) throw new RoutineLimitError(this.#max);
		if (data.routines.some(r => r.name === input.name)) throw new Error(`Routine name taken: ${input.name}`);
		if (approvalId !== undefined && data.routines.some(r => r.approvalId === approvalId))
			throw new Error(`Approval already used: ${approvalId}`);
		if (approvalId !== undefined && !(await this.#isApproved(botId, approvalId))) {
			throw new Error(`Routine needs an approved inbox item; ${approvalId} is not approved for ${botId}`);
		}
		const now = this.#now();
		const routine: RoutineRecord = {
			id: `rt-${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
			botId,
			name: input.name,
			schedule: input.schedule,
			prompt: input.prompt,
			goal: input.goal,
			allowedEffects: input.allowedEffects ?? [],
			perRunBudget: input.perRunBudget,
			catchUp: input.catchUp ?? "run_once",
			catchUpMax: input.catchUpMax,
			enabled: true,
			approvedAt: now,
			...(typeof approval === "string" ? { approvalId: approval } : { approvedBy: approval.decidedBy }),
		};
		data.routines.push(routine);
		data.cursors[routine.id] = now;
		this.#write(botId, data);
		return routine;
	}

	listRoutines(botId?: BotId): RoutineRecord[] {
		return (botId ? [botId] : this.#bots()).flatMap(b => this.#read(b).routines);
	}

	getRoutine(idOrName: string, botId?: BotId): RoutineRecord | undefined {
		try {
			return this.#locate(idOrName, botId).routine;
		} catch {
			return undefined;
		}
	}

	pauseRoutine(idOrName: string, botId?: BotId): RoutineRecord {
		const { botId: b, data, routine } = this.#locate(idOrName, botId);
		routine.enabled = false;
		this.#write(b, data);
		return routine;
	}

	/** Resume from now: fires that fell inside the pause are not caught up. */
	resumeRoutine(idOrName: string, botId?: BotId): RoutineRecord {
		const { botId: b, data, routine } = this.#locate(idOrName, botId);
		routine.enabled = true;
		data.cursors[routine.id] = this.#now();
		this.#write(b, data);
		return routine;
	}

	removeRoutine(idOrName: string, botId?: BotId): RoutineRecord {
		const { botId: b, data, routine } = this.#locate(idOrName, botId);
		data.routines = data.routines.filter(r => r.id !== routine.id);
		delete data.cursors[routine.id];
		delete data.triggerState[routine.id];
		this.#write(b, data);
		return routine;
	}

	getTriggerState(routine: RoutineRecord): string | undefined {
		return this.#read(routine.botId).triggerState[routine.id];
	}

	setTriggerState(routine: RoutineRecord, value: string): void {
		const data = this.#read(routine.botId);
		data.triggerState[routine.id] = value;
		this.#write(routine.botId, data);
	}

	/** Enqueue a run of `routine` for an event; `eventKey` makes it exactly-once per event. */
	enqueueRun(
		routine: RoutineRecord,
		eventKey: string,
		dueAt: number,
		prompt = routine.prompt,
		missed = false,
	): WakeRecord {
		return this.queue.enqueueWake(routine.botId, {
			dueAt,
			source: { kind: routine.schedule.kind === "trigger" ? "trigger" : "routine", ref: routine.id },
			prompt,
			requestId: `routine:${routine.id}:${eventKey}`,
			missed,
		});
	}

	#firesBetween(routine: RoutineRecord, from: number, to: number): number[] {
		const fires: number[] = [];
		const s = routine.schedule;
		if (s.kind === "interval") {
			for (let t = from + s.everyMs; t <= to && fires.length < MAX_ENUMERATED_FIRES; t += s.everyMs) fires.push(t);
		} else if (s.kind === "cron") {
			const spec = parseCron(s.expr);
			for (
				let t = nextCronFire(spec, from, this.#tz);
				t !== undefined && t <= to;
				t = nextCronFire(spec, t, this.#tz)
			) {
				fires.push(t);
				if (fires.length >= MAX_ENUMERATED_FIRES) break;
			}
		}
		return fires;
	}

	/**
	 * Enqueue wakes for every enabled time-based routine due by `now`. Fires older than the
	 * grace window were missed during downtime and follow the routine's catch-up policy.
	 * Returns the wakes enqueued to run.
	 */
	fireRoutines(now: number = this.#now()): WakeRecord[] {
		const out: WakeRecord[] = [];
		for (const botId of this.#bots()) {
			const data = this.#read(botId);
			let dirty = false;
			for (const routine of data.routines) {
				if (!routine.enabled || routine.schedule.kind === "trigger") continue;
				const fires = this.#firesBetween(routine, data.cursors[routine.id] ?? now, now);
				if (fires.length === 0) continue;
				const fresh = fires.filter(t => t >= now - this.#grace);
				const overdue = fires.slice(0, fires.length - fresh.length);
				let { run, missed } = applyCatchUp(overdue, routine.catchUp, routine.catchUpMax ?? DEFAULT_CATCH_UP_MAX);
				if (fresh.length > 0 && routine.catchUp === "run_once") {
					missed = overdue;
					run = [];
				}
				for (const t of missed) this.enqueueRun(routine, String(t), t, routine.prompt, true);
				for (const t of [...run, ...fresh]) out.push(this.enqueueRun(routine, String(t), t));
				data.cursors[routine.id] = fires[fires.length - 1];
				dirty = true;
			}
			if (dirty) this.#write(botId, data);
		}
		return out;
	}
}

export function openRoutineStore(opts: RoutineStoreOptions): RoutineStore {
	return new RoutineStore(opts);
}
