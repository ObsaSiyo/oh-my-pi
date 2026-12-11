/**
 * Cheap, read-only sources for the Durable bots panel's sub-lines: git state of the bot's workspace
 * (cached 5 s), the cost ledger (linked workflow envelope, else the per-session cost log under
 * `<config root>/costs/`), and the project ledger's task cards. Nothing here writes.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getConfigRootDir, isRecord } from "@oh-my-pi/pi-utils";
import { budgetSnapshot } from "../budget/visibility";
import type { BotRecord } from "./types";

export const SOURCE_CACHE_MS = 5_000;

const cache = new Map<string, { at: number; value: Promise<unknown> }>();

/** `load()` memoized per `key` for {@link SOURCE_CACHE_MS}; `now` is injectable for tests. */
export function cached<T>(key: string, load: () => Promise<T>, now: () => number = Date.now): Promise<T> {
	const hit = cache.get(key);
	if (hit && now() - hit.at < SOURCE_CACHE_MS) return hit.value as Promise<T>;
	const value = load();
	cache.set(key, { at: now(), value });
	return value;
}

/** Forget every cached read (tests). */
export function clearSourceCache(): void {
	cache.clear();
}

export interface WorkspaceState {
	branch?: string;
	dirty: number;
	ahead?: number;
	lastCommitAt?: number;
}

export function readWorkspace(cwd: string): Promise<WorkspaceState | undefined> {
	return cached(`ws:${cwd}`, async () => {
		try {
			const repo = vcs.git(cwd);
			if (!repo) return undefined;
			const [branch, summary] = await Promise.all([repo.currentBranch(), repo.statusSummary()]);
			let ahead: number | undefined;
			try {
				ahead = (await repo.revListRange("@{u}", "HEAD")).length;
			} catch {
				// No upstream.
			}
			let lastCommitAt: number | undefined;
			try {
				const date = (await repo.commitDetails("HEAD")).author.date;
				const t = date ? Date.parse(date) : Number.NaN;
				if (Number.isFinite(t)) lastCommitAt = t;
			} catch {
				// Empty repository.
			}
			return {
				...(branch ? { branch } : {}),
				dirty: summary.staged + summary.unstaged + summary.untracked,
				...(ahead ? { ahead } : {}),
				...(lastCommitAt !== undefined ? { lastCommitAt } : {}),
			};
		} catch {
			return undefined;
		}
	});
}

export interface CostLedger {
	reserved: number;
	settled: number;
	unknown: number;
	remaining?: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Totals of a per-session cost log (JSONL, one operation per line): `reserved`, the settled
 * `cost`/`settled`/`measured` amount, and operations with `unknown: true` (or a numeric count).
 */
export function readCostLog(text: string): CostLedger | undefined {
	const total: CostLedger = { reserved: 0, settled: 0, unknown: 0 };
	let seen = false;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(entry)) continue;
		seen = true;
		total.reserved += num(entry.reserved);
		total.settled += num(entry.cost ?? entry.settled ?? entry.measured);
		total.unknown += entry.unknown === true ? 1 : num(entry.unknown);
	}
	return seen ? total : undefined;
}

/** The bot's cost ledger: its linked envelope's, else its session's cost log. */
export function readLedger(bot: BotRecord): Promise<CostLedger | undefined> {
	return cached(`cost:${bot.id}:${bot.workflowId ?? ""}:${bot.sessionFile ?? ""}`, async () => {
		try {
			if (bot.workflowId) {
				const s = await budgetSnapshot(bot.workflowId);
				if (s.status !== "unknown")
					return {
						reserved: s.reserved,
						settled: s.measured + s.estimated,
						unknown: s.unknown,
						remaining: s.remaining,
					};
			}
			if (!bot.sessionFile) return undefined;
			const base = path.basename(bot.sessionFile).replace(/\.[^.]+$/, "");
			for (const ext of ["jsonl", "json"]) {
				try {
					const found = readCostLog(
						await Bun.file(path.join(getConfigRootDir(), "costs", `${base}.${ext}`)).text(),
					);
					if (found) return found;
				} catch {
					// Try the next name.
				}
			}
			return undefined;
		} catch {
			return undefined;
		}
	});
}

const CARD_HEAD = /^- \[([ xX])\] \*\*[\w-]+ /;

/** Open and closed cards of project-ledger task files (`- [ ] **id Title**`). */
export function countProjectCards(files: readonly string[]): { open: number; closed: number } {
	let open = 0;
	let closed = 0;
	for (const text of files)
		for (const line of text.split("\n")) {
			const m = line.match(CARD_HEAD);
			if (!m) continue;
			if (m[1] === " ") open++;
			else closed++;
		}
	return { open, closed };
}

/** The project ledger of a workspace: its `tasks/*.md` cards (omp-project-work grammar); undefined when none. */
export function readProjectLedger(cwd: string): Promise<{ name: string; open: number; closed: number } | undefined> {
	return cached(`project:${cwd}`, async () => {
		try {
			const dir = path.join(cwd, "tasks");
			const names = (await fs.readdir(dir)).filter(n => n.endsWith(".md"));
			const texts = await Promise.all(names.map(n => Bun.file(path.join(dir, n)).text()));
			const counts = countProjectCards(texts);
			return counts.open + counts.closed > 0 ? { name: path.basename(cwd), ...counts } : undefined;
		} catch {
			return undefined;
		}
	});
}
