/**
 * Own usage of a subagent read from its session file, for hosts whose `subagents` op lists an idle
 * or running subagent without tokens or cost. Cached per file by size and mtime.
 */
import * as fs from "node:fs/promises";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SubagentUsageRow } from "./usage";

/** Own usage in session JSONL: assistant messages and `model_usage` entries (task results are children's). */
export function sessionFileUsage(text: string): { tokens: number; cost: number } {
	let tokens = 0;
	let cost = 0;
	for (const line of text.split("\n")) {
		if (!line.includes('"usage"')) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(entry)) continue;
		const usage =
			entry.type === "model_usage"
				? entry.usage
				: entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant"
					? entry.message.usage
					: undefined;
		if (!isRecord(usage)) continue;
		const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
		tokens += n(usage.input) + n(usage.output) + n(usage.cacheWrite);
		cost += isRecord(usage.cost) ? n(usage.cost.total) : 0;
	}
	return { tokens, cost };
}

const cache = new Map<string, { stamp: string; usage: { tokens: number; cost: number } }>();

async function fileUsage(file: string): Promise<{ tokens: number; cost: number } | undefined> {
	try {
		const stat = await fs.stat(file);
		const stamp = `${stat.size}:${stat.mtimeMs}`;
		const hit = cache.get(file);
		if (hit?.stamp === stamp) return hit.usage;
		const usage = sessionFileUsage(await Bun.file(file).text());
		cache.set(file, { stamp, usage });
		return usage;
	} catch {
		return undefined;
	}
}

/** `rows` with tokens and cost filled from their session files where the host gave none. */
export async function fillSubagentUsage(rows: readonly SubagentUsageRow[]): Promise<SubagentUsageRow[]> {
	return Promise.all(
		rows.map(async row => {
			if ((row.tokens !== undefined && row.cost !== undefined) || !row.sessionFile) return row;
			const usage = await fileUsage(row.sessionFile);
			return usage ? { ...row, tokens: row.tokens ?? usage.tokens, cost: row.cost ?? usage.cost } : row;
		}),
	);
}
