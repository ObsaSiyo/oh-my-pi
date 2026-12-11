/**
 * Per-bot hard cap (B9): every bot has a frugal workflow envelope, $10 by default, covering all of its
 * runs and subagents (its sessions link to it). A bot without one is migrated onto a $10 envelope.
 */
import { BUDGET_CREATE_KIND, createEnvelope } from "../budget/decisions";
import { readEnvelope } from "../budget/envelope-store";
import type { BotStore } from "./store";
import type { BotPolicy, BotRecord } from "./types";

export const DEFAULT_BOT_CAP_USD = 10;

/** A bot's spending policy; records without the field are frugal (B8). */
export function botPolicy(bot: Pick<BotRecord, "policy">): BotPolicy {
	return bot.policy ?? "frugal";
}

/** Create `workflowId`'s envelope as the owner's act of creating (or migrating) the bot. */
export async function createBotEnvelope(
	bot: Pick<BotRecord, "id">,
	workflowId: string,
	ceiling: number,
	budgetsDir: string,
): Promise<void> {
	const approvalId = `bot-envelope:${bot.id}`;
	let spent = false;
	await createEnvelope(
		{ workflowId, owner: "owner", scope: "workflow", unit: "usd", ceiling },
		{ approvalId },
		{
			consume: (id, kind) => {
				if (spent || id !== approvalId || kind !== BUDGET_CREATE_KIND) return false;
				spent = true;
				return true;
			},
		},
		{ linkWorkflow: () => {} },
		budgetsDir,
	);
}

/**
 * Put every bot without an envelope on a `bot-<name>` $10 one and link it. Idempotent and cheap:
 * bots already linked are skipped; an existing envelope of that name is linked, not recreated.
 * Returns the names migrated.
 */
export async function migrateBotEnvelopes(store: BotStore, budgetsDir: string): Promise<string[]> {
	const migrated: string[] = [];
	for (const bot of await store.list()) {
		if (bot.workflowId) continue;
		const workflowId = `bot-${bot.name}`;
		const existing = await readEnvelope(workflowId, budgetsDir);
		if (existing.state !== "known" || existing.envelope.status === "closed")
			await createBotEnvelope(bot, workflowId, DEFAULT_BOT_CAP_USD, budgetsDir);
		// Ours only when we just made it; an envelope that already existed is not ours to close.
		const made = existing.state !== "known" || existing.envelope.status === "closed";
		await store.update(bot.id, { workflowId, ...(made ? { ownedEnvelope: workflowId } : {}) }, bot.revision);
		migrated.push(bot.name);
	}
	return migrated;
}
