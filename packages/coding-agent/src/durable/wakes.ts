/**
 * Durable wake queue (D5).
 *
 * Each bot keeps an append-only `wakes.jsonl` (last record per id wins) and a
 * `delivered.jsonl` ledger of request ids. A wake left `delivering` by a crash stays
 * `delivering` on reopen: the supervisor settles it as interrupted (failed), never redelivers it,
 * because the run may already have had effects. The ledger makes delivery
 * once-in-effect: a request id that is already in the ledger is never handed out again.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BotEventType, BotId, WakeRecord } from "./types";

export type JournalFn = (botId: BotId, type: BotEventType, data: Record<string, unknown>) => void;

export interface WakeQueueOptions {
	/** Directory that holds one sub-directory per bot (`<config root>/bots`). */
	root: string;
	now?: () => number;
	journal?: JournalFn;
}

export interface EnqueueInput {
	dueAt: number;
	source: WakeRecord["source"];
	prompt: string;
	requestId?: string;
	/** Record the wake directly as `missed` (catch-up policy decided not to run it). */
	missed?: boolean;
}

const WAKES_FILE = "wakes.jsonl";
const LEDGER_FILE = "delivered.jsonl";

function readJsonl<T>(file: string): T[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: T[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// a torn final line from a crash mid-append is ignored
		}
	}
	return out;
}

function appendJsonl(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

interface BotState {
	wakes: Map<string, WakeRecord>;
	byRequest: Map<string, string>;
	delivered: Set<string>;
}

export class WakeQueue {
	readonly root: string;
	#now: () => number;
	#journal?: JournalFn;
	#bots = new Map<BotId, BotState>();

	constructor(opts: WakeQueueOptions) {
		this.root = opts.root;
		this.#now = opts.now ?? Date.now;
		this.#journal = opts.journal;
		this.#loadAll();
	}

	#dir(botId: BotId): string {
		return path.join(this.root, botId);
	}

	#loadAll(): void {
		let entries: string[];
		try {
			entries = fs.readdirSync(this.root);
		} catch {
			return;
		}
		for (const botId of entries) {
			if (!fs.existsSync(path.join(this.root, botId, WAKES_FILE))) continue;
			this.#state(botId);
		}
	}

	/**
	 * Re-read every bot's files to pick up wakes appended by other processes.
	 */
	reload(): void {
		this.#bots.clear();
		this.#loadAll();
	}

	#state(botId: BotId): BotState {
		let s = this.#bots.get(botId);
		if (s) return s;
		s = { wakes: new Map(), byRequest: new Map(), delivered: new Set() };
		for (const w of readJsonl<WakeRecord>(path.join(this.#dir(botId), WAKES_FILE))) {
			s.wakes.set(w.id, w);
			s.byRequest.set(w.requestId, w.id);
		}
		for (const e of readJsonl<{ requestId: string }>(path.join(this.#dir(botId), LEDGER_FILE))) {
			s.delivered.add(e.requestId);
		}
		this.#bots.set(botId, s);
		return s;
	}

	#put(w: WakeRecord): WakeRecord {
		const s = this.#state(w.botId);
		s.wakes.set(w.id, w);
		s.byRequest.set(w.requestId, w.id);
		appendJsonl(path.join(this.#dir(w.botId), WAKES_FILE), w);
		return w;
	}

	#find(id: string): WakeRecord {
		for (const s of this.#bots.values()) {
			const w = s.wakes.get(id);
			if (w) return w;
		}
		throw new Error(`Unknown wake: ${id}`);
	}

	/** Enqueue a wake. A repeated request id returns the existing wake instead of a duplicate. */
	enqueueWake(botId: BotId, input: EnqueueInput): WakeRecord {
		const s = this.#state(botId);
		if (input.requestId) {
			const existing = s.byRequest.get(input.requestId);
			if (existing) return s.wakes.get(existing)!;
		}
		const now = this.#now();
		const id = `wake-${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
		const wake: WakeRecord = {
			id,
			botId,
			dueAt: input.dueAt,
			source: input.source,
			prompt: input.prompt,
			requestId: input.requestId ?? id,
			status: input.missed ? "missed" : "pending",
			attempts: 0,
		};
		this.#put(wake);
		if (input.missed) this.#journal?.(botId, "wake_missed", { wakeId: id, dueAt: wake.dueAt, source: wake.source });
		return wake;
	}

	get(id: string): WakeRecord | undefined {
		for (const s of this.#bots.values()) {
			const w = s.wakes.get(id);
			if (w) return w;
		}
		return undefined;
	}

	list(botId?: BotId): WakeRecord[] {
		const ids = botId ? [botId] : [...this.#bots.keys()];
		const out: WakeRecord[] = [];
		for (const b of ids) out.push(...this.#state(b).wakes.values());
		return out.sort((a, b) => a.dueAt - b.dueAt);
	}

	/** Pending wakes due at or before `now`, oldest first; never one whose request id was already delivered. */
	dueWakes(now: number = this.#now()): WakeRecord[] {
		const out: WakeRecord[] = [];
		for (const s of this.#bots.values()) {
			for (const w of s.wakes.values()) {
				if (w.status !== "pending" || w.dueAt > now) continue;
				if (s.delivered.has(w.requestId)) {
					this.#put({ ...w, status: "delivered" });
					continue;
				}
				out.push(w);
			}
		}
		return out.sort((a, b) => a.dueAt - b.dueAt);
	}

	isDelivered(botId: BotId, requestId: string): boolean {
		return this.#state(botId).delivered.has(requestId);
	}

	markDelivering(id: string): WakeRecord {
		const w = this.#find(id);
		this.#journal?.(w.botId, "wake_due", { wakeId: id, requestId: w.requestId, source: w.source });
		return this.#put({ ...w, status: "delivering", attempts: w.attempts + 1 });
	}

	markDelivered(id: string): WakeRecord {
		const w = this.#find(id);
		const s = this.#state(w.botId);
		if (!s.delivered.has(w.requestId)) {
			s.delivered.add(w.requestId);
			appendJsonl(path.join(this.#dir(w.botId), LEDGER_FILE), { requestId: w.requestId, at: this.#now() });
		}
		this.#journal?.(w.botId, "wake_delivered", { wakeId: id, requestId: w.requestId });
		return this.#put({ ...w, status: "delivered", lastError: undefined });
	}

	/** Failed attempt: back to pending for a retry (due again at `retryAt` when given) unless `final`. */
	markFailed(id: string, err: unknown, final = false, retryAt?: number): WakeRecord {
		const w = this.#find(id);
		const lastError = err instanceof Error ? err.message : String(err);
		const dueAt = !final && retryAt !== undefined ? retryAt : w.dueAt;
		return this.#put({ ...w, status: final ? "failed" : "pending", dueAt, lastError });
	}

	/** Cancel a pending wake; one already delivering or settled cannot be taken back. */
	cancel(id: string): WakeRecord {
		const w = this.#find(id);
		if (w.status !== "pending") throw new Error(`Wake ${id} is ${w.status}; only a pending wake can be cancelled`);
		this.#journal?.(w.botId, "wake_cancelled", { wakeId: id, requestId: w.requestId, source: w.source });
		return this.#put({ ...w, status: "cancelled" });
	}

	/** Move a pending wake to `dueAt` (reorders delivery). */
	retime(id: string, dueAt: number): WakeRecord {
		const w = this.#find(id);
		if (w.status !== "pending") throw new Error(`Wake ${id} is ${w.status}; only a pending wake can be retimed`);
		this.#journal?.(w.botId, "wake_retimed", { wakeId: id, from: w.dueAt, to: dueAt });
		return this.#put({ ...w, dueAt });
	}

	nextDueAt(): number | undefined {
		let next: number | undefined;
		for (const s of this.#bots.values()) {
			for (const w of s.wakes.values()) {
				if (w.status === "pending" && (next === undefined || w.dueAt < next)) next = w.dueAt;
			}
		}
		return next;
	}
}

export function openWakeQueue(opts: WakeQueueOptions): WakeQueue {
	return new WakeQueue(opts);
}

export type CatchUpPolicy = "run_once" | "skip" | "run_all";
export const DEFAULT_CATCH_UP_MAX = 10;

/**
 * Split fire times missed during downtime into the ones to run and the ones to mark missed.
 * `fires` are ascending; all are already due.
 */
export function applyCatchUp(
	fires: number[],
	policy: CatchUpPolicy,
	max: number = DEFAULT_CATCH_UP_MAX,
): { run: number[]; missed: number[] } {
	if (fires.length === 0) return { run: [], missed: [] };
	switch (policy) {
		case "skip":
			return { run: [], missed: fires };
		case "run_once":
			return { run: [fires[fires.length - 1]], missed: fires.slice(0, -1) };
		case "run_all": {
			const bound = Math.max(1, max);
			const cut = Math.max(0, fires.length - bound);
			return { run: fires.slice(cut), missed: fires.slice(0, cut) };
		}
	}
}
