/**
 * Bounded per-bot memory (facts, notes, artifact links). Every entry records its source and time;
 * the owner can edit or delete entries; every write is journaled as `memory_write`.
 */
import type { BotId } from "./types";
import { appendBotEvent, botPaths, botsRoot, readJson, withBotLock, writeJsonAtomic } from "./store";

export const MAX_MEMORY_ENTRIES = 200;
export const MAX_MEMORY_TEXT = 2000;
export const DEFAULT_MEMORY_CONTEXT_CHARS = 8000;

export type MemoryKind = "fact" | "note" | "link";

export interface MemorySource {
	/** Who wrote it: a run, the owner, a handoff… */
	kind: string;
	/** Run id, tool call, artifact name… */
	ref?: string;
}

export interface MemoryEntry {
	id: string;
	kind: MemoryKind;
	/** Facts are unique by key; writing a known key replaces the value. */
	key?: string;
	text: string;
	source: MemorySource;
	createdAt: number;
	updatedAt: number;
}

export interface MemoryOptions {
	root?: string;
	now?: () => number;
}

interface MemoryFile {
	entries: MemoryEntry[];
}

async function mutate<T>(
	botId: BotId,
	opts: MemoryOptions,
	fn: (entries: MemoryEntry[], ts: number) => { result: T; op: string; entry: MemoryEntry },
): Promise<T> {
	const root = opts.root ?? botsRoot();
	const ts = (opts.now ?? Date.now)();
	const file = botPaths(botId, root).memory;
	const { result, op, entry } = await withBotLock(
		botId,
		async () => {
			const entries = (await readJson<MemoryFile>(file))?.entries ?? [];
			const out = fn(entries, ts);
			await writeJsonAtomic(file, { entries } satisfies MemoryFile);
			return out;
		},
		root,
	);
	await appendBotEvent(
		botId,
		"memory_write",
		{ op, id: entry.id, kind: entry.kind, key: entry.key, source: entry.source },
		{ root, now: () => ts },
	);
	return result;
}

function checkText(text: string): void {
	if (text.length > MAX_MEMORY_TEXT) throw new Error(`Memory entry exceeds ${MAX_MEMORY_TEXT} chars`);
}

export interface MemoryInput {
	kind: MemoryKind;
	key?: string;
	text: string;
	source: MemorySource;
}

/** Add an entry (or replace a fact with the same key); evicts the oldest past {@link MAX_MEMORY_ENTRIES}. */
export async function writeMemory(botId: BotId, input: MemoryInput, opts: MemoryOptions = {}): Promise<MemoryEntry> {
	checkText(input.text);
	return mutate(botId, opts, (entries, ts) => {
		const existing =
			input.kind === "fact" && input.key !== undefined
				? entries.find(e => e.kind === "fact" && e.key === input.key)
				: undefined;
		if (existing) {
			Object.assign(existing, { text: input.text, source: input.source, updatedAt: ts });
			return { result: existing, op: "update", entry: existing };
		}
		const entry: MemoryEntry = {
			id: `mem-${ts.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
			...input,
			createdAt: ts,
			updatedAt: ts,
		};
		entries.push(entry);
		if (entries.length > MAX_MEMORY_ENTRIES) entries.splice(0, entries.length - MAX_MEMORY_ENTRIES);
		return { result: entry, op: "add", entry };
	});
}

/** Owner edit: replaces the text and marks the source as the owner. */
export async function editMemory(
	botId: BotId,
	id: string,
	text: string,
	opts: MemoryOptions = {},
): Promise<MemoryEntry> {
	checkText(text);
	return mutate(botId, opts, (entries, ts) => {
		const entry = entries.find(e => e.id === id);
		if (!entry) throw new Error(`No memory entry ${id}`);
		Object.assign(entry, { text, source: { kind: "owner" }, updatedAt: ts });
		return { result: entry, op: "edit", entry };
	});
}

export async function deleteMemory(botId: BotId, id: string, opts: MemoryOptions = {}): Promise<void> {
	return mutate(botId, opts, entries => {
		const index = entries.findIndex(e => e.id === id);
		if (index < 0) throw new Error(`No memory entry ${id}`);
		const [entry] = entries.splice(index, 1);
		return { result: undefined, op: "delete", entry };
	});
}

/** Entries oldest → newest. */
export async function listMemory(botId: BotId, opts: { root?: string } = {}): Promise<MemoryEntry[]> {
	return (await readJson<MemoryFile>(botPaths(botId, opts.root ?? botsRoot()).memory))?.entries ?? [];
}

/**
 * Text block for the bot's context on a wake: newest entries first, each with its source and time,
 * cut to `maxChars`. Empty when the bot has no memory.
 */
export async function memoryContext(botId: BotId, opts: { root?: string; maxChars?: number } = {}): Promise<string> {
	const entries = await listMemory(botId, opts);
	if (entries.length === 0) return "";
	const maxChars = opts.maxChars ?? DEFAULT_MEMORY_CONTEXT_CHARS;
	const header = "## Memory (recalled; reread current records before acting)";
	const lines: string[] = [];
	let used = header.length;
	const sorted = entries.toSorted((a, b) => b.updatedAt - a.updatedAt);
	let shown = 0;
	for (const e of sorted) {
		const label = e.kind === "fact" && e.key ? `fact ${e.key}` : e.kind;
		const source = e.source.ref ? `${e.source.kind}:${e.source.ref}` : e.source.kind;
		const line = `- [${label}] ${e.text} (source ${source}, ${new Date(e.updatedAt).toISOString()})`;
		// Reserve room for the omission footer.
		if (used + 1 + line.length + 40 > maxChars) break;
		lines.push(line);
		used += 1 + line.length;
		shown++;
	}
	if (shown < sorted.length) lines.push(`(${sorted.length - shown} older entries omitted)`);
	return [header, ...lines].join("\n");
}
