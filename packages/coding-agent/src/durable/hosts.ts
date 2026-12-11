/**
 * Where a running bot's automation endpoint lives: `<bots root>/<id>/host.json` holds the pid and
 * session id of the supervisor's child for that bot, so `omp automation --bot` can address it.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { botsRoot, readJson, writeJsonAtomic } from "./store";
import type { BotId } from "./types";

export interface BotHost {
	pid: number;
	sessionId: string;
}

function hostFile(botId: BotId, root: string): string {
	return path.join(root, botId, "host.json");
}

export async function writeBotHost(botId: BotId, host: BotHost, root: string = botsRoot()): Promise<void> {
	await writeJsonAtomic(hostFile(botId, root), host);
}

export async function clearBotHost(botId: BotId, root: string = botsRoot()): Promise<void> {
	await fs.rm(hostFile(botId, root), { force: true });
}

/** The running child for `botId`, or undefined when the bot has no live host. */
export async function botHost(botId: BotId, root: string = botsRoot()): Promise<BotHost | undefined> {
	const host = await readJson<BotHost>(hostFile(botId, root));
	if (!host || typeof host.pid !== "number" || typeof host.sessionId !== "string") return undefined;
	try {
		process.kill(host.pid, 0);
	} catch {
		return undefined;
	}
	return { pid: host.pid, sessionId: host.sessionId };
}
