/**
 * `omp bot <action>`: durable agents. Dispatches to the action tables each durable slice exports.
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { actions as inboxActions } from "../durable/cli/inbox";
import { actions as storeActions } from "../durable/cli/store";
import { actions as supervisorActions } from "../durable/cli/supervisor";
import { actions as surfacesActions } from "../durable/cli/surfaces";
import { actions as wakesActions } from "../durable/cli/wakes";
import type { BotAction, BotFlags } from "../durable/types";

export const BOT_DESCRIPTION = "Create, run and inspect durable agents (bots): records, memory, routines, inbox";

/** Flags that never take a value, so `rm --yes alpha` keeps `alpha` positional. */
const BOOLEAN_FLAGS: Record<string, true> = {
	yes: true,
	json: true,
	force: true,
	all: true,
	follow: true,
	help: true,
	"dry-run": true,
};

/** Merge slice action tables; two slices claiming one action name is a programming error. */
export function mergeActionTables(tables: Record<string, Record<string, BotAction>>): Record<string, BotAction> {
	const merged: Record<string, BotAction> = {};
	const owner: Record<string, string> = {};
	for (const [slice, table] of Object.entries(tables)) {
		for (const [name, action] of Object.entries(table)) {
			if (Object.hasOwn(merged, name)) {
				throw new Error(`omp bot action "${name}" is defined by both ${owner[name]} and ${slice}`);
			}
			merged[name] = action;
			owner[name] = slice;
		}
	}
	return merged;
}

const ACTIONS = mergeActionTables({
	store: storeActions,
	wakes: wakesActions,
	supervisor: supervisorActions,
	inbox: inboxActions,
	surfaces: surfacesActions,
});

export function parseBotArgv(argv: string[]): { action: string | undefined; args: string[]; flags: BotFlags } {
	const positionals: string[] = [];
	const flags: BotFlags = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (!token.startsWith("--") || token === "--") {
			positionals.push(token);
			continue;
		}
		const eq = token.indexOf("=");
		if (eq > 0) {
			flags[token.slice(2, eq)] = token.slice(eq + 1);
			continue;
		}
		const key = token.slice(2);
		const next = argv[i + 1];
		if (BOOLEAN_FLAGS[key] || next === undefined || next.startsWith("--")) flags[key] = true;
		else {
			flags[key] = next;
			i++;
		}
	}
	const [action, ...args] = positionals;
	return { action, args, flags };
}

function usage(): string {
	const width = Math.max(...Object.keys(ACTIONS).map(k => k.length));
	const rows = Object.entries(ACTIONS)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, a]) => `  ${name.padEnd(width)}  ${a.summary}`);
	return `Usage: omp bot <action> [args] [--flags]\n\n${BOT_DESCRIPTION}\n\nActions:\n${rows.join("\n")}\n`;
}

/** Run `omp bot` with the argv after `bot`; returns the exit code. */
export async function runBot(argv: string[]): Promise<number> {
	const { action, args, flags } = parseBotArgv(argv);
	if (!action || action === "help" || (flags.help && !action)) {
		process.stdout.write(usage());
		return 0;
	}
	const handler = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
	if (!handler) {
		process.stderr.write(`Unknown bot action: ${action}\n\n${usage()}`);
		return 2;
	}
	return handler.run(args, flags);
}

export default class Bot extends Command {
	static description = BOT_DESCRIPTION;
	static strict = false;

	async run(): Promise<void> {
		process.exitCode = await runBot(this.argv);
	}
}
