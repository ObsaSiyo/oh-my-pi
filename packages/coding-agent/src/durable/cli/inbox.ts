import { decideBotApproval } from "../../automation/observe-control";
import { exportAudit, saveAudit } from "../audit";
import type { BotAction } from "../types";

function decideAction(approve: boolean): BotAction {
	const verb = approve ? "approve" : "deny";
	return {
		summary: `${approve ? "Approve" : "Deny"} a pending bot inbox item from \`approvals\`: ${verb} <id>`,
		async run(args, flags) {
			const [id] = args;
			if (!id) {
				process.stderr.write(`Usage: omp automation ${verb} <id>\n`);
				return 2;
			}
			const by = typeof flags.by === "string" ? flags.by : "owner";
			const record = await decideBotApproval(id, approve, by);
			if (flags.json) process.stdout.write(`${JSON.stringify(record)}\n`);
			else process.stdout.write(`${record.approvalId}: ${record.state}\n`);
			return record.state === (approve ? "approved" : "denied") ? 0 : 1;
		},
	};
}

export const actions: Record<string, BotAction> = {
	approve: decideAction(true),
	deny: decideAction(false),
	audit: {
		summary: "Export a bot's audit trail as JSONL: audit <bot> [--save]",
		async run(args, flags) {
			const [bot] = args;
			if (!bot) {
				process.stderr.write("Usage: omp automation audit <bot> [--save]\n");
				return 2;
			}
			if (flags.save) process.stdout.write(`${await saveAudit(bot)}\n`);
			else process.stdout.write(await exportAudit(bot));
			return 0;
		},
	},
};
