/**
 * Shared observation core for the local automation endpoint (spec A10/A12).
 *
 * One ordered journal per host process: every observable change becomes an
 * {@link ObservationEvent} with a monotonic `sequence`. Events live in a bounded in-memory
 * ring (the poll source) and are appended to an owner-only, size-capped per-session file so
 * a restarted host can mark work that was still open as `interrupted` / `uncertain`.
 *
 * Feeds never copy state: they emit what changed, and snapshots are always read from the
 * live source (registry, job manager, todo state, session stats).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getBaseConfigRoot, isEnoent } from "@oh-my-pi/pi-utils";
import { redactPayload } from "./redact";

/** Most events kept in memory; older ones move the floor and answer `cursor_expired`. */
export const MAX_RING_EVENTS = 5_000;
/** Longest wait a long-poll may request. */
export const MAX_WAIT_MS = 30_000;
/** Most events one poll returns. */
export const MAX_EVENTS_PER_POLL = 500;
/** Journal file size before it rotates to `<file>.1` (one generation kept). */
export const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;

/** IDs that tie an event to the run, tool, subagent, job or approval it concerns. */
export interface CorrelationIds {
	runId?: string;
	requestId?: string;
	toolCallId?: string;
	subagentId?: string;
	parentId?: string;
	jobId?: string;
	approvalId?: string;
}

/**
 * Something that opens and later closes (a run, tool call, subagent, job, approval). The core
 * tracks open keys so a restarted host can report them as interrupted.
 */
export interface Lifecycle {
	key: string;
	state: "open" | "closed";
}

export interface ObservationEvent {
	sequence: number;
	at: number;
	sessionId: string;
	type: string;
	ids?: CorrelationIds;
	lifecycle?: Lifecycle;
	data?: unknown;
}

export type EventsResult =
	| { kind: "events"; events: ObservationEvent[]; sequence: number; floor: number; heartbeatAt: number }
	| { kind: "expired"; sequence: number; floor: number };

/** A text field cut to a bound; `length` is the full length so callers know what was dropped. */
export interface BoundedText {
	text: string;
	truncated: boolean;
	length: number;
}

/** Keep the head (or tail) of `text` within `max` characters and report the cut. */
export function bounded(text: string, max: number, keep: "head" | "tail" = "head"): BoundedText {
	if (text.length <= max) return { text, truncated: false, length: text.length };
	return {
		text: keep === "head" ? text.slice(0, max) : text.slice(text.length - max),
		truncated: true,
		length: text.length,
	};
}

/** Owner-only directory of per-session journals. */
export function automationJournalDir(): string {
	return path.join(getBaseConfigRoot(), "run", "automation-journal");
}

export interface ObservationJournalOptions {
	/** Journal directory override (tests); `null` disables the on-disk journal. */
	dir?: string | null;
	ringSize?: number;
	maxJournalBytes?: number;
	now?: () => number;
}

interface Waiter {
	after: number;
	resolve: () => void;
}

export class ObservationJournal {
	readonly #ring: ObservationEvent[] = [];
	readonly #open = new Map<string, ObservationEvent>();
	readonly #waiters = new Set<Waiter>();
	readonly #switchListeners = new Set<() => void>();
	readonly #dir: string | null;
	readonly #ringSize: number;
	readonly #maxJournalBytes: number;
	readonly #now: () => number;
	#sequence = 0;
	#floor = 0;
	#sessionId: string;
	#file: string | undefined;

	constructor(sessionId: string, options: ObservationJournalOptions = {}) {
		this.#dir = options.dir === undefined ? automationJournalDir() : options.dir;
		this.#ringSize = options.ringSize ?? MAX_RING_EVENTS;
		this.#maxJournalBytes = options.maxJournalBytes ?? MAX_JOURNAL_BYTES;
		this.#now = options.now ?? Date.now;
		this.#sessionId = sessionId;
		this.#openFile(sessionId);
	}

	get sequence(): number {
		return this.#sequence;
	}

	get floor(): number {
		return this.#floor;
	}

	get sessionId(): string {
		return this.#sessionId;
	}

	/** Record one change. Payloads pass through redaction before they are kept anywhere. */
	emit(type: string, data?: unknown, ids?: CorrelationIds, lifecycle?: Lifecycle): ObservationEvent {
		const event: ObservationEvent = {
			sequence: ++this.#sequence,
			at: this.#now(),
			sessionId: this.#sessionId,
			type,
		};
		if (ids && Object.keys(ids).length > 0) event.ids = ids;
		if (lifecycle) {
			event.lifecycle = lifecycle;
			if (lifecycle.state === "open") this.#open.set(lifecycle.key, event);
			else this.#open.delete(lifecycle.key);
		}
		if (data !== undefined) event.data = redactPayload(data);
		this.#ring.push(event);
		if (this.#ring.length > this.#ringSize) {
			const dropped = this.#ring.splice(0, this.#ring.length - this.#ringSize);
			this.#floor = dropped[dropped.length - 1]!.sequence;
		}
		this.#append(event);
		for (const waiter of this.#waiters) if (event.sequence > waiter.after) waiter.resolve();
		return event;
	}

	/** Keys of work still open (runs, tools, subagents, jobs, approvals). */
	openKeys(): string[] {
		return [...this.#open.keys()];
	}

	/**
	 * Events after `after`, waiting up to `waitMs` for the first one. A cursor older than the
	 * ring floor is expired: the caller re-reads the snapshot and continues from `sequence`.
	 */
	async events(after: number, limit = MAX_EVENTS_PER_POLL, waitMs = 0, signal?: AbortSignal): Promise<EventsResult> {
		if (after < this.#floor) return { kind: "expired", sequence: this.#sequence, floor: this.#floor };
		const cap = Math.max(1, Math.min(limit, MAX_EVENTS_PER_POLL));
		const wait = Math.max(0, Math.min(waitMs, MAX_WAIT_MS));
		if (this.#sequence <= after && wait > 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			const waiter: Waiter = { after, resolve };
			this.#waiters.add(waiter);
			const timer = setTimeout(resolve, wait);
			const onAbort = (): void => resolve();
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				await promise;
			} finally {
				clearTimeout(timer);
				this.#waiters.delete(waiter);
				signal?.removeEventListener("abort", onAbort);
			}
			if (after < this.#floor) return { kind: "expired", sequence: this.#sequence, floor: this.#floor };
		}
		const start = this.#ring.findIndex(event => event.sequence > after);
		const events = start < 0 ? [] : this.#ring.slice(start, start + cap);
		return { kind: "events", events, sequence: this.#sequence, floor: this.#floor, heartbeatAt: this.#now() };
	}

	/**
	 * Run `listener` when the host switches session, before the old session's open work is closed:
	 * a source that knows how its own work ends can close it first instead of leaving it uncertain.
	 */
	onSessionSwitch(listener: () => void): () => void {
		this.#switchListeners.add(listener);
		return () => this.#switchListeners.delete(listener);
	}

	/**
	 * The host now shows another session: close what the old one left open as interrupted,
	 * announce the switch, and journal into the new session's file.
	 */
	switchSession(sessionId: string): void {
		if (sessionId === this.#sessionId) return;
		const previous = this.#sessionId;
		for (const listener of this.#switchListeners) listener();
		this.#closeOpen("session_switched");
		this.#sessionId = sessionId;
		this.#openFile(sessionId);
		this.emit("session_switched", { from: previous, to: sessionId });
	}

	/** Process exit: mark open work interrupted and stop writing. */
	close(): void {
		this.#closeOpen("host_closed");
		this.#file = undefined;
		for (const waiter of this.#waiters) waiter.resolve();
	}

	#closeOpen(reason: string): void {
		// Deleting the visited entry during Map iteration is safe; emit() closes each key.
		for (const [key, opened] of this.#open) {
			this.emit(
				"interrupted",
				{ openedType: opened.type, openedSequence: opened.sequence, reason, uncertain: true },
				opened.ids,
				{ key, state: "closed" },
			);
		}
	}

	#openFile(sessionId: string): void {
		if (this.#dir === null) return;
		fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		const file = path.join(this.#dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
		const leftOpen = readOpenEntries(file);
		this.#file = file;
		// A previous host of this session ended without closing these: say so, never guess an outcome.
		for (const opened of leftOpen) {
			this.emit(
				"interrupted",
				{
					openedType: opened.type,
					openedAt: opened.at,
					reason: "previous_host_ended",
					uncertain: true,
				},
				opened.ids,
				{ key: opened.lifecycle!.key, state: "closed" },
			);
		}
	}

	#append(event: ObservationEvent): void {
		if (!this.#file) return;
		let text = `${JSON.stringify(event)}\n`;
		try {
			const size = fs.statSync(this.#file).size;
			if (size + Buffer.byteLength(text) > this.#maxJournalBytes) {
				fs.renameSync(this.#file, `${this.#file}.1`);
				// Carry still-open work into the fresh file so a crash after rotation still reports it.
				let carried = "";
				for (const opened of this.#open.values()) if (opened !== event) carried += `${JSON.stringify(opened)}\n`;
				text = carried + text;
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		fs.appendFileSync(this.#file, text, { mode: 0o600 });
	}
}

/** Entries a journal file left open (opened, never closed). Unreadable lines are skipped. */
function readOpenEntries(file: string): ObservationEvent[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const open = new Map<string, ObservationEvent>();
	for (const line of text.split("\n")) {
		if (!line) continue;
		let event: ObservationEvent;
		try {
			event = JSON.parse(line) as ObservationEvent;
		} catch {
			continue;
		}
		const lifecycle = event.lifecycle;
		if (!lifecycle) continue;
		if (lifecycle.state === "open") open.set(lifecycle.key, event);
		else open.delete(lifecycle.key);
	}
	return [...open.values()];
}
