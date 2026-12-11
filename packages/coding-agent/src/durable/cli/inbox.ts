import { exportAudit, saveAudit } from "../audit";
import { decide, listInbox, pending } from "../inbox";
import { openBotStore } from "../store";

export type BotAction = {
	summary: string;
	run(args: string[], flags: Record<string, string | boolean | undefined>): Promise<number>;
};

async function resolveBotId(name: string | undefined): Promise<string | undefined> {
	if (!name) return undefined;
	const bot = await openBotStore().get(name);
	if (!bot) throw new Error(`Unknown bot: ${name}`);
	return bot.id;
}

function decideAction(approve: boolean): BotAction {
	return {
		summary: `${approve ? "Approve" : "Deny"} a pending inbox item: omp bot ${approve ? "approve" : "deny"} <itemId>`,
		async run(args, flags) {
			const [id] = args;
			if (!id) {
				process.stderr.write(`Usage: omp bot ${approve ? "approve" : "deny"} <itemId>\n`);
				return 2;
			}
			const item = await decide(id, approve, typeof flags.by === "string" ? flags.by : "owner");
			if (flags.json) process.stdout.write(`${JSON.stringify(item)}\n`);
			else process.stdout.write(`${item.id}: ${item.status}${item.decidedBy ? ` by ${item.decidedBy}` : ""}\n`);
			return item.status === (approve ? "approved" : "denied") ? 0 : 1;
		},
	};
}

export const actions: Record<string, BotAction> = {
	approvals: {
		summary: "List inbox items: omp bot approvals [bot] [--all] [--json]",
		async run(args, flags) {
			const botId = await resolveBotId(args[0]);
			const items = flags.all ? await listInbox(botId) : await pending(botId);
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(items)}\n`);
				return 0;
			}
			if (items.length === 0) process.stdout.write("No pending approvals\n");
			for (const i of items) {
				const expires = new Date(i.expiresAt).toISOString();
				process.stdout.write(
					`${i.id}  ${i.botId}  ${i.kind}  ${i.status}  ${i.title}  (expires ${expires})\n  ${i.effect}\n`,
				);
			}
			return 0;
		},
	},
	approve: decideAction(true),
	deny: decideAction(false),
	audit: {
		summary: "Export a bot's audit trail as JSONL: omp bot audit <bot> [--save]",
		async run(args, flags) {
			const [bot] = args;
			if (!bot) {
				process.stderr.write("Usage: omp bot audit <bot> [--save]\n");
				return 2;
			}
			if (flags.save) process.stdout.write(`${await saveAudit(bot)}\n`);
			else process.stdout.write(await exportAudit(bot));
			return 0;
		},
	},
};
