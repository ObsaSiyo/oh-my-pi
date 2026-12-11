/**
 * Audit trail export for one bot (D16): wake → approval → run → tools → artifacts → spend, as redacted
 * JSONL ordered by time. Sources are the automation journal (events tagged with the bot), its inbox, the linked budget ledger and the
 * session/artifact files it references (by path, not content).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { budgetsDir } from "../budget/envelope-store";
import { BudgetLedger } from "../budget/ledger";
import { redactPayload } from "../automation/redact";
import { listInbox } from "./inbox";
import { openBotStore, readBotEvents } from "./store";
import type { BotId } from "./types";

export interface AuditRecord {
	ts: number;
	botId: BotId;
	source: "journal" | "inbox" | "budget" | "session" | "artifact";
	type: string;
	data: unknown;
}

export interface AuditOptions {
	root?: string;
	budgetDir?: string;
}

export interface RetentionPolicy {
	/** Drop exports and decided inbox items older than this. */
	maxAgeMs: number;
	/** Keep the newest exports whose total size fits. */
	maxBytes: number;
	now?: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { maxAgeMs: 90 * 24 * 60 * 60_000, maxBytes: 64 * 1024 * 1024 };

/** Every linked record of a bot's trail, oldest first, redacted. */
export async function collectAudit(idOrName: string, opts?: AuditOptions): Promise<AuditRecord[]> {
	const store = openBotStore(opts?.root);
	const bot = await store.get(idOrName);
	if (!bot) throw new Error(`Unknown bot: ${idOrName}`);
	const records: AuditRecord[] = [];
	const sessions = new Set<string>();
	if (bot.sessionFile) sessions.add(bot.sessionFile);

	for (const e of await readBotEvents(bot.id, { root: opts?.root })) {
		records.push({ ts: e.ts, botId: bot.id, source: "journal", type: e.type, data: e.data });
		if (e.data && typeof e.data === "object" && "sessionFile" in e.data && typeof e.data.sessionFile === "string") {
			sessions.add(e.data.sessionFile);
		}
	}
	for (const item of await listInbox(bot.id, { root: opts?.root })) {
		records.push({ ts: item.createdAt, botId: bot.id, source: "inbox", type: `inbox_${item.status}`, data: item });
	}
	if (bot.workflowId) {
		const ledger = new BudgetLedger(bot.workflowId, opts?.budgetDir ?? budgetsDir());
		for (const entry of await ledger.entries()) {
			records.push({
				ts: Date.parse(entry.at),
				botId: bot.id,
				source: "budget",
				type: `spend_${entry.kind}`,
				data: { workflowId: bot.workflowId, ...entry },
			});
		}
	}
	for (const file of sessions) {
		const stat = await fs.stat(file).catch(() => undefined);
		records.push({
			ts: stat?.mtimeMs ?? bot.updatedAt,
			botId: bot.id,
			source: "session",
			type: "session_file",
			data: { path: file, exists: !!stat, bytes: stat?.size },
		});
	}
	const artifactsDir = store.paths(bot.id).artifacts;
	let names: string[] = [];
	try {
		names = await fs.readdir(artifactsDir);
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	for (const name of names) {
		const file = path.join(artifactsDir, name);
		const stat = await fs.stat(file);
		if (!stat.isFile()) continue;
		records.push({
			ts: stat.mtimeMs,
			botId: bot.id,
			source: "artifact",
			type: "artifact_file",
			data: { path: file, bytes: stat.size },
		});
	}
	// Stable sort keeps same-timestamp records in source order (journal before its effects).
	return records.sort((a, b) => a.ts - b.ts).map(r => redactPayload(r));
}

/** Render a bot's trail as JSONL. */
export async function exportAudit(idOrName: string, opts?: AuditOptions): Promise<string> {
	const records = await collectAudit(idOrName, opts);
	return records.map(r => `${JSON.stringify(r)}\n`).join("");
}

/** Write an export under `<bot dir>/audit/` and apply retention; returns the file path. */
export async function saveAudit(
	idOrName: string,
	opts?: AuditOptions & { retention?: RetentionPolicy },
): Promise<string> {
	const store = openBotStore(opts?.root);
	const bot = await store.get(idOrName);
	if (!bot) throw new Error(`Unknown bot: ${idOrName}`);
	const dir = path.join(store.paths(bot.id).dir, "audit");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
	await fs.writeFile(file, await exportAudit(bot.id, opts), { mode: 0o600 });
	await applyRetention(bot.id, opts?.retention ?? DEFAULT_RETENTION, opts);
	return file;
}

/**
 * Retention: delete audit exports older than `maxAgeMs` or beyond `maxBytes` (newest kept), and
 * decided inbox items older than `maxAgeMs`. Pending items are never pruned.
 */
export async function applyRetention(botId: BotId, policy: RetentionPolicy, opts?: AuditOptions): Promise<void> {
	const store = openBotStore(opts?.root);
	const paths = store.paths(botId);
	const now = policy.now ?? Date.now();
	const auditDir = path.join(paths.dir, "audit");
	let names: string[] = [];
	try {
		names = await fs.readdir(auditDir);
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	const exports = await Promise.all(
		names
			.filter(n => n.endsWith(".jsonl"))
			.map(async n => {
				const file = path.join(auditDir, n);
				return { file, stat: await fs.stat(file) };
			}),
	);
	exports.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
	let total = 0;
	for (const { file, stat } of exports) {
		total += stat.size;
		if (now - stat.mtimeMs > policy.maxAgeMs || total > policy.maxBytes) await fs.rm(file, { force: true });
	}
	for (const item of await listInbox(botId, { root: opts?.root })) {
		if (item.status === "pending" || now - (item.decidedAt ?? item.createdAt) <= policy.maxAgeMs) continue;
		await fs.rm(path.join(paths.inbox, `${item.id}.json`), { force: true });
	}
}
