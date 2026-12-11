/**
 * Durable agent ("bot") records under `<config root>/bots/<botId>/`: atomic JSON writes behind
 * OS file locks, optimistic revisions, and the per-bot redacted, rotating journal.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getConfigRootDir, isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import { redactPayload } from "../automation/redact";
import type { BotEvent, BotEventType, BotId, BotRecord } from "./types";

export const BOT_NAME_RE = /^[a-z0-9-]{1,40}$/;
export const MAX_ROLE_BYTES = 8 * 1024;
export const JOURNAL_MAX_BYTES = 4 * 1024 * 1024;

export class RevisionConflict extends Error {
	constructor(
		readonly botId: BotId,
		readonly expected: number,
		readonly actual: number,
	) {
		super(`Bot ${botId} is at revision ${actual}, not ${expected}`);
		this.name = "RevisionConflict";
	}
}

export class BotNameTaken extends Error {
	constructor(readonly botName: string) {
		super(`A bot named "${botName}" already exists`);
		this.name = "BotNameTaken";
	}
}

let rootOverride: string | undefined;

/** Directory holding every bot (`<config root>/bots`). */
export function botsRoot(): string {
	return rootOverride ?? path.join(getConfigRootDir(), "bots");
}

/** Point every default-root store and journal call at `dir` (tests); `undefined` restores the default. */
export function setBotsRoot(dir: string | undefined): void {
	rootOverride = dir;
}

export interface BotPaths {
	dir: string;
	record: string;
	memory: string;
	artifacts: string;
	wakes: string;
	routines: string;
	inbox: string;
	journal: string;
}

export function botPaths(id: BotId, root: string = botsRoot()): BotPaths {
	if (!/^bot-[a-z0-9]+$/.test(id)) throw new Error(`Invalid bot id: ${id}`);
	const dir = path.join(root, id);
	return {
		dir,
		record: path.join(dir, "bot.json"),
		memory: path.join(dir, "memory.json"),
		artifacts: path.join(dir, "artifacts"),
		wakes: path.join(dir, "wakes.jsonl"),
		routines: path.join(dir, "routines"),
		inbox: path.join(dir, "inbox"),
		journal: path.join(dir, "journal.jsonl"),
	};
}

/** Create `dir` (and parents) and force it to 0700. */
export async function ensurePrivateDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700);
}

/** Write `value` as JSON via tmp + rename, mode 0600. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(tmp, file);
}

/** Parsed JSON at `file`, or `undefined` when it does not exist. */
export async function readJson<T>(file: string): Promise<T | undefined> {
	try {
		return JSON.parse(await fs.readFile(file, "utf8")) as T;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/** Run `fn` holding the bot's exclusive lock (`<bot dir>/bot.json.lock`). */
export async function withBotLock<T>(id: BotId, fn: () => Promise<T>, root: string = botsRoot()): Promise<T> {
	const p = botPaths(id, root);
	await ensurePrivateDir(p.dir);
	return withFileLock(p.record, fn);
}

export interface CreateBotInput {
	name: string;
	role: string;
	cwd: string;
	repo?: string;
	model?: string;
	thinking?: string;
	toolAllowlist?: string[];
	workflowId?: string;
	sessionFile?: string;
}

export type BotPatch = Partial<Omit<BotRecord, "id" | "createdAt" | "updatedAt" | "revision">>;

export interface BotStore {
	root: string;
	list(): Promise<BotRecord[]>;
	get(idOrName: string): Promise<BotRecord | undefined>;
	create(input: CreateBotInput): Promise<BotRecord>;
	update(id: BotId, patch: BotPatch, expectedRevision: number): Promise<BotRecord>;
	remove(id: BotId): Promise<void>;
	paths(id: BotId): BotPaths;
}

function validate(record: Pick<BotRecord, "name" | "role">): void {
	if (!BOT_NAME_RE.test(record.name)) throw new Error(`Invalid bot name "${record.name}": use [a-z0-9-]{1,40}`);
	if (Buffer.byteLength(record.role, "utf8") > MAX_ROLE_BYTES) throw new Error("Bot role exceeds 8 KiB");
}

export function openBotStore(root: string = botsRoot(), now: () => number = Date.now): BotStore {
	// Serializes name-uniqueness checks across bots.
	const indexLock = path.join(root, "index");

	async function list(): Promise<BotRecord[]> {
		let entries: string[];
		try {
			entries = await fs.readdir(root);
		} catch (err) {
			if (isEnoent(err)) return [];
			throw err;
		}
		const records = await Promise.all(
			entries.filter(e => e.startsWith("bot-")).map(e => readJson<BotRecord>(botPaths(e, root).record)),
		);
		return records.filter((r): r is BotRecord => !!r).sort((a, b) => a.createdAt - b.createdAt);
	}

	async function get(idOrName: string): Promise<BotRecord | undefined> {
		if (/^bot-[a-z0-9]+$/.test(idOrName)) {
			const byId = await readJson<BotRecord>(botPaths(idOrName, root).record);
			if (byId) return byId;
		}
		return (await list()).find(b => b.name === idOrName);
	}

	async function create(input: CreateBotInput): Promise<BotRecord> {
		validate(input);
		await ensurePrivateDir(root);
		return withFileLock(indexLock, async () => {
			if ((await list()).some(b => b.name === input.name)) throw new BotNameTaken(input.name);
			const ts = now();
			const record: BotRecord = {
				...input,
				id: `bot-${ts.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
				state: "idle",
				createdAt: ts,
				updatedAt: ts,
				revision: 1,
			};
			const p = botPaths(record.id, root);
			await ensurePrivateDir(p.dir);
			await writeJsonAtomic(p.record, record);
			return record;
		});
	}

	async function update(id: BotId, patch: BotPatch, expectedRevision: number): Promise<BotRecord> {
		const apply = () =>
			withBotLock(
				id,
				async () => {
					const current = await readJson<BotRecord>(botPaths(id, root).record);
					if (!current) throw new Error(`No bot ${id}`);
					if (current.revision !== expectedRevision)
						throw new RevisionConflict(id, expectedRevision, current.revision);
					const next: BotRecord = { ...current, ...patch, id, revision: current.revision + 1, updatedAt: now() };
					validate(next);
					if (patch.name !== undefined && patch.name !== current.name) {
						if ((await list()).some(b => b.name === patch.name && b.id !== id))
							throw new BotNameTaken(patch.name);
					}
					await writeJsonAtomic(botPaths(id, root).record, next);
					return next;
				},
				root,
			);
		// Renames take the index lock so two bots cannot claim one name.
		return patch.name === undefined ? apply() : withFileLock(indexLock, apply);
	}

	async function remove(id: BotId): Promise<void> {
		await fs.rm(botPaths(id, root).dir, { recursive: true, force: true });
	}

	return { root, list, get, create, update, remove, paths: id => botPaths(id, root) };
}

export interface JournalOptions {
	root?: string;
	now?: () => number;
	/** Rotation threshold; defaults to 4 MiB. */
	maxBytes?: number;
}

/** Append a redacted event to the bot's journal, rotating to `journal.jsonl.1` past `maxBytes`. */
export async function appendBotEvent(
	botId: BotId,
	type: BotEventType,
	data: Record<string, unknown>,
	opts: JournalOptions = {},
): Promise<void> {
	const p = botPaths(botId, opts.root ?? botsRoot());
	const event: BotEvent = { ts: (opts.now ?? Date.now)(), botId, type, data: redactPayload(data) };
	const line = `${JSON.stringify(event)}\n`;
	const maxBytes = opts.maxBytes ?? JOURNAL_MAX_BYTES;
	await ensurePrivateDir(p.dir);
	await withFileLock(p.journal, async () => {
		let size = 0;
		try {
			size = (await fs.stat(p.journal)).size;
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (size > 0 && size + Buffer.byteLength(line) > maxBytes) await fs.rename(p.journal, `${p.journal}.1`);
		await fs.appendFile(p.journal, line, { mode: 0o600 });
	});
}

/** Journal events oldest → newest, including the rotated generation; `limit` keeps the last N. */
export async function readBotEvents(botId: BotId, opts: { root?: string; limit?: number } = {}): Promise<BotEvent[]> {
	const p = botPaths(botId, opts.root ?? botsRoot());
	const events: BotEvent[] = [];
	for (const file of [`${p.journal}.1`, p.journal]) {
		let text: string;
		try {
			text = await fs.readFile(file, "utf8");
		} catch (err) {
			if (isEnoent(err)) continue;
			throw err;
		}
		for (const line of text.split("\n")) if (line) events.push(JSON.parse(line) as BotEvent);
	}
	return opts.limit === undefined ? events : events.slice(-opts.limit);
}
