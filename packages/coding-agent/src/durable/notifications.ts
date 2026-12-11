/**
 * Bot notifications from the bot journal (no second channel): a supervisor event that ends a run,
 * pauses a bot or asks for approval becomes one notification per interactive session, once.
 *
 * Each session keeps a cursor (the journal sequence delivered, per bot) persisted by its host as a
 * custom session entry. A new session starts at the journal's current end (no replay); a reopened
 * one delivers whatever it missed while closed, collapsed per bot. Delivery happens before the cursor
 * is saved, so a crash between them redelivers (at-least-once); the in-process high-water mark
 * dedupes by sequence within a run.
 */
import { formatCost } from "../modes/view-model/overlays/agent-hub-renderer";
import type { BotEvent, BotId, BotRecord } from "./types";
import { readUsage } from "./usage";

export const BOT_NOTIFICATIONS_ENTRY = "bot_notifications";
export const BOT_NOTIFICATION_MESSAGE = "bot-notification";
/** Journal events read per bot per poll. */
const SCAN = 2000;

export type NotificationKind = "finished" | "failed" | "interrupted" | "paused" | "approval";

export interface BotNotification {
	botId: BotId;
	name: string;
	kind: NotificationKind;
	/** The chat notice (also the panel badge's source). */
	text: string;
	/** The compact message for the agent. */
	agentText: string;
	/** Highest journal sequence covered. */
	seq: number;
	/** Short badge for the panel row. */
	badge: string;
}

export interface CursorData {
	/** Delivered journal sequence per bot. */
	seqs: Record<BotId, number>;
}

export interface CursorStore {
	load(): CursorData | undefined;
	save(data: CursorData): void;
}

export interface NotifierDeps {
	root: string;
	anyBots(root: string): Promise<boolean>;
	listBots(): Promise<BotRecord[]>;
	readEvents(botId: BotId, limit: number): Promise<BotEvent[]>;
	/** Commits since a run's start HEAD, for the run's notice. */
	commitsSince?(cwd: string, base: string): Promise<number | undefined>;
	/** Show and send; resolve once handed over (the cursor is saved after). */
	deliver(batch: readonly BotNotification[]): void | Promise<void>;
	cursor: CursorStore;
}

const firstLine = (text: string): string =>
	text
		.split(/\r?\n/)
		.find(l => l.trim())
		?.trim()
		.slice(0, 120) ?? "";

function toNotification(
	bot: BotRecord,
	e: BotEvent,
	events: readonly BotEvent[],
	commits: number | undefined,
): BotNotification | undefined {
	const base = { botId: bot.id, name: bot.name, seq: e.seq ?? 0 };
	const more = `/bots ${bot.name}`;
	const make = (kind: NotificationKind, text: string, badge: string, tail = ""): BotNotification => ({
		...base,
		kind,
		text,
		badge,
		agentText: `${text}${tail ? ` · ${tail}` : ""} · ${more}`,
	});
	if (e.type === "run_end") {
		const status = String(e.data.status ?? "completed");
		if (status === "retry") return undefined;
		const cost = readUsage(e.data.usage)?.cost;
		const parts = [
			...(commits !== undefined && commits > 0 ? [`${commits} commit${commits === 1 ? "" : "s"}`] : []),
			...(cost !== undefined ? [formatCost(cost)] : []),
		];
		const summary = typeof e.data.summary === "string" ? firstLine(e.data.summary) : "";
		const error = typeof e.data.error === "string" ? firstLine(e.data.error) : "";
		if (status === "completed")
			return make(
				"finished",
				`Durable bot ${bot.name} finished${parts.length ? ` · ${parts.join(" · ")}` : ""}`,
				"finished",
				summary ? `"${summary}"` : "",
			);
		return make(
			"failed",
			`Durable bot ${bot.name} ${status}${error ? `: ${error}` : ""}${parts.length ? ` · ${parts.join(" · ")}` : ""}`,
			status,
		);
	}
	if (e.type === "interrupted")
		return make(
			"interrupted",
			`Durable bot ${bot.name} interrupted: ${firstLine(String(e.data.reason ?? "run interrupted"))}`,
			"interrupted",
		);
	if ((e.type as string) === "budget_stop")
		return make("paused", `Durable bot ${bot.name} paused: budget`, "paused", firstLine(String(e.data.reason ?? "")));
	if (e.type === "approval_open")
		return make(
			"approval",
			`Durable bot ${bot.name} needs approval: ${firstLine(String(e.data.title ?? e.data.kind ?? "request"))}`,
			"needs approval",
		);
	void events;
	return undefined;
}

/** Fold several notifications of one bot into one. */
export function collapse(items: readonly BotNotification[]): BotNotification {
	if (items.length === 1) return items[0]!;
	const last = items[items.length - 1]!;
	const counts = new Map<NotificationKind, number>();
	for (const n of items) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
	const detail = [...counts].map(([k, n]) => `${n} ${k}`).join(", ");
	const text = `Durable bot ${last.name}: ${items.length} events while you were away (${detail}); latest: ${last.text.replace(`Durable bot ${last.name} `, "")}`;
	return { ...last, text, agentText: `${text} · /bots ${last.name}` };
}

export class BotNotifier {
	readonly #deps: NotifierDeps;
	readonly #high = new Map<BotId, number>();
	#state: CursorData | undefined;
	#busy = false;

	constructor(deps: NotifierDeps) {
		this.#deps = deps;
	}

	/** Forget in-memory state (the session changed); the next poll reloads its cursor. */
	reset(): void {
		this.#state = undefined;
		this.#high.clear();
	}

	/** One poll: deliver what is new, then persist the cursor. Returns what was delivered. */
	async poll(): Promise<BotNotification[]> {
		if (this.#busy) return [];
		this.#busy = true;
		try {
			if (!(await this.#deps.anyBots(this.#deps.root))) return [];
			const bots = await this.#deps.listBots();
			const loaded = (this.#state ??= this.#deps.cursor.load());
			const fresh = loaded === undefined;
			// A private copy: the store's object is the persisted one.
			const state: CursorData = { seqs: { ...loaded?.seqs } };
			this.#state = state;
			const out: BotNotification[] = [];
			let dirty = fresh;
			const highs = new Map<BotId, number>();
			for (const bot of bots) {
				// Supervisor events only: the child's own session journal has its own sequence.
				const events = (await this.#deps.readEvents(bot.id, SCAN)).filter(
					e => e.sessionId === bot.id && e.seq !== undefined,
				);
				const end = events.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
				// A new session starts at now; a bot seen for the first time later starts at 0.
				if (fresh) {
					state.seqs[bot.id] = end;
					continue;
				}
				const since = Math.max(state.seqs[bot.id] ?? 0, this.#high.get(bot.id) ?? 0);
				const made: BotNotification[] = [];
				for (const e of events) {
					if ((e.seq ?? 0) <= since) continue;
					let commits: number | undefined;
					if (e.type === "run_end" && this.#deps.commitsSince) {
						const start = [...events]
							.reverse()
							.find(s => s.type === "run_start" && s.data.wakeId === e.data.wakeId);
						if (typeof start?.data.head === "string")
							commits = await this.#deps.commitsSince(bot.cwd, start.data.head);
					}
					const n = toNotification(bot, e, events, commits);
					if (n) made.push(n);
				}
				if (end > since) {
					if (made.length > 0) out.push({ ...collapse(made), seq: end });
					highs.set(bot.id, end);
					dirty = true;
				}
			}
			if (out.length > 0) await this.#deps.deliver(out);
			// Delivered: only now do the in-process mark and the cursor advance.
			for (const [id, seq] of highs) {
				this.#high.set(id, seq);
				state.seqs[id] = seq;
			}
			if (dirty) this.#deps.cursor.save({ seqs: { ...state.seqs } });
			return out;
		} finally {
			this.#busy = false;
		}
	}
}
