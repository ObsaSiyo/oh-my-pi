/**
 * Agent-to-agent work (D10): direct messages and groups of 2–6 bots with asynchronous handoffs.
 *
 * A handoff carries text plus artifact references. Delivering it to a bot enqueues one `message` wake
 * (idempotent on the handoff's request id) and journals `handoff_out` on the sender and `handoff_in` on
 * the recipient. Live omp sessions reach bots over the existing IRC bus through {@link attachBotReceivers}.
 */
import * as path from "node:path";
import type { IrcBusApi } from "../irc/bus";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "./store";
import type { BotEventType, BotId, BotRecord, WakeRecord } from "./types";

export const GROUP_MIN = 2;
export const GROUP_MAX = 6;
/** Longest handoff text accepted; the wake prompt carries it whole. */
export const HANDOFF_TEXT_MAX = 16_000;

export interface ArtifactRef {
	/** Bot owning the artifact (its `artifacts` dir), or absent for a plain path. */
	botId?: BotId;
	path: string;
	title?: string;
}

export interface Handoff {
	id: string;
	/** Bot id, or a live session agent id when sent over IRC. */
	from: string;
	to: BotId;
	groupId?: string;
	text: string;
	artifacts: ArtifactRef[];
	ts: number;
}

export interface BotGroup {
	id: string;
	name: string;
	members: BotId[];
	createdAt: number;
}

export interface CollabDeps {
	getBot(idOrName: string): Promise<BotRecord | undefined>;
	enqueueWake(
		botId: BotId,
		input: { dueAt: number; source: WakeRecord["source"]; prompt: string; requestId?: string },
	): WakeRecord | Promise<WakeRecord>;
	appendBotEvent(botId: BotId, type: BotEventType, data: Record<string, unknown>): Promise<void>;
	/** `<config>/bots/groups.json`. */
	groupsFile: string;
	now(): number;
	newId(): string;
}

export interface SendInput {
	from: string;
	to: string;
	text: string;
	artifacts?: ArtifactRef[];
	groupId?: string;
	/** Stable id; a retried send with the same id enqueues no second wake. */
	handoffId?: string;
}

function handoffPrompt(h: Handoff, fromName: string): string {
	const lines = [`Handoff ${h.id} from ${fromName}${h.groupId ? ` (group ${h.groupId})` : ""}:`, "", h.text];
	if (h.artifacts.length > 0) {
		lines.push("", "Artifacts:");
		for (const a of h.artifacts)
			lines.push(`- ${a.botId ? `${a.botId}:` : ""}${a.path}${a.title ? ` — ${a.title}` : ""}`);
	}
	return lines.join("\n");
}

function validateArtifacts(artifacts: ArtifactRef[]): ArtifactRef[] {
	return artifacts.map(a => {
		if (!a || typeof a.path !== "string" || !a.path.trim()) throw new Error("Artifact references need a path.");
		return { ...(a.botId ? { botId: a.botId } : {}), path: a.path, ...(a.title ? { title: a.title } : {}) };
	});
}

/** Hand `text` (+ artifact refs) to bot `to`: one `message` wake, journaled on both sides. */
export async function sendHandoff(deps: CollabDeps, input: SendInput): Promise<{ handoff: Handoff; wake: WakeRecord }> {
	const text = input.text;
	if (!text.trim()) throw new Error("A handoff needs non-empty text.");
	if (text.length > HANDOFF_TEXT_MAX) throw new Error(`Handoff text exceeds ${HANDOFF_TEXT_MAX} characters.`);
	const recipient = await deps.getBot(input.to);
	if (!recipient) throw new Error(`Unknown bot: ${input.to}`);
	const senderBot = await deps.getBot(input.from);
	const from = senderBot?.id ?? input.from;
	if (from === recipient.id) throw new Error("A bot cannot hand off to itself.");
	const handoff: Handoff = {
		id: input.handoffId ?? deps.newId(),
		from,
		to: recipient.id,
		...(input.groupId ? { groupId: input.groupId } : {}),
		text,
		artifacts: validateArtifacts(input.artifacts ?? []),
		ts: deps.now(),
	};
	const wake = await deps.enqueueWake(recipient.id, {
		dueAt: handoff.ts,
		source: { kind: "message", ref: from },
		prompt: handoffPrompt(handoff, senderBot?.name ?? from),
		requestId: `handoff:${handoff.id}:${recipient.id}`,
	});
	const record = { handoffId: handoff.id, groupId: handoff.groupId, artifacts: handoff.artifacts, wakeId: wake.id };
	if (senderBot) await deps.appendBotEvent(senderBot.id, "handoff_out", { ...record, to: recipient.id, text });
	await deps.appendBotEvent(recipient.id, "handoff_in", { ...record, from, text });
	return { handoff, wake };
}

async function readGroups(file: string): Promise<BotGroup[]> {
	return (await readJson<BotGroup[]>(file)) ?? [];
}

export async function listGroups(deps: Pick<CollabDeps, "groupsFile">): Promise<BotGroup[]> {
	return readGroups(deps.groupsFile);
}

export async function getGroup(deps: Pick<CollabDeps, "groupsFile">, idOrName: string): Promise<BotGroup | undefined> {
	return (await readGroups(deps.groupsFile)).find(g => g.id === idOrName || g.name === idOrName);
}

/** A group of 2–6 distinct bots. */
export async function createGroup(deps: CollabDeps, name: string, members: string[]): Promise<BotGroup> {
	if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error("Group names are [a-z0-9-]{1,40}.");
	const ids: BotId[] = [];
	for (const m of members) {
		const bot = await deps.getBot(m);
		if (!bot) throw new Error(`Unknown bot: ${m}`);
		if (!ids.includes(bot.id)) ids.push(bot.id);
	}
	if (ids.length < GROUP_MIN || ids.length > GROUP_MAX)
		throw new Error(`A group holds ${GROUP_MIN}–${GROUP_MAX} distinct bots; got ${ids.length}.`);
	const groups = await readGroups(deps.groupsFile);
	if (groups.some(g => g.name === name)) throw new Error(`Group "${name}" already exists.`);
	const group: BotGroup = { id: `grp-${deps.newId()}`, name, members: ids, createdAt: deps.now() };
	await ensurePrivateDir(path.dirname(deps.groupsFile));
	await writeJsonAtomic(deps.groupsFile, [...groups, group]);
	return group;
}

/** Hand off from a member to every other member of the group. */
export async function groupSend(
	deps: CollabDeps,
	input: { group: string; from: string; text: string; artifacts?: ArtifactRef[]; handoffId?: string },
): Promise<Handoff[]> {
	const group = await getGroup(deps, input.group);
	if (!group) throw new Error(`Unknown group: ${input.group}`);
	const sender = await deps.getBot(input.from);
	if (!sender || !group.members.includes(sender.id))
		throw new Error(`${input.from} is not a member of group ${group.name}.`);
	const handoffId = input.handoffId ?? deps.newId();
	const out: Handoff[] = [];
	for (const to of group.members) {
		if (to === sender.id) continue;
		const { handoff } = await sendHandoff(deps, {
			from: sender.id,
			to,
			text: input.text,
			artifacts: input.artifacts,
			groupId: group.id,
			handoffId,
		});
		out.push(handoff);
	}
	return out;
}

/**
 * Make bots reachable from a live omp session over the IRC bus: a message sent to a bot id becomes a handoff
 * (and so a `message` wake). Returns the detach for all receivers.
 */
export function attachBotReceivers(bus: IrcBusApi, deps: CollabDeps, botIds: BotId[]): () => void {
	const detaches = botIds
		.filter(id => !bus.hasReceiver(id))
		.map(id =>
			bus.attachReceiver(id, async message => {
				await sendHandoff(deps, { from: message.from, to: id, text: message.body, handoffId: message.id });
			}),
		);
	return () => {
		for (const detach of detaches) detach();
	};
}

/**
 * Attach IRC receivers for every stored bot, by id and by name (a name already taken by another receiver is
 * skipped). No bots, or no bots dir, attaches nothing. Returns the detach.
 */
export async function attachLocalBotReceivers(
	bus: IrcBusApi,
	deps: CollabDeps & { listBots(): Promise<BotRecord[]> },
): Promise<() => void> {
	const detaches: Array<() => void> = [];
	for (const bot of await deps.listBots()) {
		for (const key of [bot.id, bot.name]) {
			if (bus.hasReceiver(key)) continue;
			detaches.push(
				bus.attachReceiver(key, async message => {
					await sendHandoff(deps, { from: message.from, to: bot.id, text: message.body, handoffId: message.id });
				}),
			);
		}
	}
	return () => {
		for (const detach of detaches) detach();
	};
}
