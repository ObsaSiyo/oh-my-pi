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
	/** Durable bot the session runs for (`OMP_BOT_ID`) or the bot an offline event concerns. */
	botId?: string;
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
	/** Stamped into every event's ids; defaults to `OMP_BOT_ID`. */
	botId?: string;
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
	readonly #botId: string | undefined;
	#sequence = 0;
	#floor = 0;
	#sessionId: string;
	#file: string | undefined;

	constructor(sessionId: string, options: ObservationJournalOptions = {}) {
		this.#dir = options.dir === undefined ? automationJournalDir() : options.dir;
		this.#ringSize = options.ringSize ?? MAX_RING_EVENTS;
		this.#maxJournalBytes = options.maxJournalBytes ?? MAX_JOURNAL_BYTES;
		this.#now = options.now ?? Date.now;
		this.#botId = options.botId ?? (process.env.OMP_BOT_ID || undefined);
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
		const allIds = this.#botId ? { ...ids, botId: this.#botId } : ids;
		if (allIds && Object.keys(allIds).length > 0) event.ids = allIds;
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
		const file = journalFile(this.#dir, sessionId);
		const leftOpen = openOf(readEntries(file));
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
		writeJournalLine(this.#file, event, this.#maxJournalBytes, () => this.#open.values());
	}
}

function journalFile(dir: string, sessionId: string): string {
	return path.join(dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
}

/** Append `event`, rotating to `<file>.1` past `maxBytes` and carrying still-open work forward. */
function writeJournalLine(
	file: string,
	event: ObservationEvent,
	maxBytes: number,
	openEntries: () => Iterable<ObservationEvent>,
): void {
	let text = `${JSON.stringify(event)}\n`;
	try {
		const size = fs.statSync(file).size;
		if (size + Buffer.byteLength(text) > maxBytes) {
			fs.renameSync(file, `${file}.1`);
			// Carry still-open work into the fresh file so a crash after rotation still reports it.
			let carried = "";
			for (const opened of openEntries()) if (opened !== event) carried += `${JSON.stringify(opened)}\n`;
			text = carried + text;
		}
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	fs.appendFileSync(file, text, { mode: 0o600 });
}

export interface AppendObservationOptions {
	/** Journal directory; defaults to {@link automationJournalDir}. */
	dir?: string;
	now?: () => number;
	maxJournalBytes?: number;
	lifecycle?: Lifecycle;
}

/**
 * Append one event to a session's journal file from outside a live host (the bot supervisor,
 * CLI actions). Same record shape, redaction and rotation as {@link ObservationJournal}; the
 * sequence continues from the file's last entry.
 */
export function appendObservationEvent(
	sessionId: string,
	type: string,
	data?: unknown,
	ids?: CorrelationIds,
	options: AppendObservationOptions = {},
): ObservationEvent {
	const dir = options.dir ?? automationJournalDir();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = journalFile(dir, sessionId);
	const entries = readEntries(file);
	const last = entries.length > 0 ? entries[entries.length - 1]!.sequence : 0;
	const event: ObservationEvent = { sequence: last + 1, at: (options.now ?? Date.now)(), sessionId, type };
	if (ids && Object.keys(ids).length > 0) event.ids = ids;
	if (options.lifecycle) event.lifecycle = options.lifecycle;
	if (data !== undefined) event.data = redactPayload(data);
	writeJournalLine(file, event, options.maxJournalBytes ?? MAX_JOURNAL_BYTES, () => openOf(entries));
	return event;
}

export interface ReadObservationOptions {
	dir?: string;
	botId?: string;
	sessionId?: string;
	/** Keep only the last N matches. */
	limit?: number;
}

/**
 * Journal events across session files (rotated generations included), oldest → newest by time,
 * optionally only those for one bot or session. Unreadable lines are skipped.
 */
export function readObservationEvents(options: ReadObservationOptions = {}): ObservationEvent[] {
	const dir = options.dir ?? automationJournalDir();
	let files: string[];
	if (options.sessionId !== undefined) {
		const current = path.basename(journalFile(dir, options.sessionId));
		files = [`${current}.1`, current];
	} else {
		try {
			files = fs.readdirSync(dir).filter(name => name.endsWith(".jsonl") || name.endsWith(".jsonl.1"));
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
	}
	const seen = new Set<string>();
	const out: ObservationEvent[] = [];
	for (const name of files) {
		for (const event of readEntries(path.join(dir, name))) {
			if (options.botId !== undefined && event.ids?.botId !== options.botId) continue;
			// Rotation carries open entries into the fresh file; count each once.
			const key = `${event.sessionId}:${event.sequence}:${event.at}:${event.type}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(event);
		}
	}
	out.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
	return options.limit === undefined ? out : out.slice(-options.limit);
}

/** Parsed entries of one journal file; missing file → none, unreadable lines skipped. */
function readEntries(file: string): ObservationEvent[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const entries: ObservationEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line) as ObservationEvent);
		} catch {}
	}
	return entries;
}

/** Entries left open (opened, never closed). */
function openOf(entries: ObservationEvent[]): ObservationEvent[] {
	const open = new Map<string, ObservationEvent>();
	for (const event of entries) {
		const lifecycle = event.lifecycle;
		if (!lifecycle) continue;
		if (lifecycle.state === "open") open.set(lifecycle.key, event);
		else open.delete(lifecycle.key);
	}
	return [...open.values()];
}
