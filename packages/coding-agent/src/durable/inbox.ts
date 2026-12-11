/**
 * Persistent approval inbox for durable bots (D11, D14).
 *
 * One `<bot dir>/inbox/<itemId>.json` per item; decisions are first-wins under the bot lock and every
 * outcome (approve, deny, timeout, policy) is journaled as `approval_open` / `approval_end`. A pending
 * item past `expiresAt` is recorded as `timeout`, which callers treat as denied.
 *
 * An `automation_request` policy (the same semantics as {@link ExtensionRunner.emitAutomationRequest})
 * may decide an item when it opens; `ask` or no answer leaves it for the owner.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { BUDGET_RAISE_KIND, raiseEnvelope } from "../budget/decisions";
import { budgetsDir, readEnvelope } from "../budget/envelope-store";
import type { AutomationRequestEvent, AutomationRequestResult } from "../extensibility/hook-events";
import { appendBotEvent, botsRoot, openBotStore, RevisionConflict, withBotLock, writeJsonAtomic } from "./store";
import type { BotId, BotRecord, InboxItem } from "./types";

export const MAX_EFFECT_CHARS = 4000;
const MAX_TITLE_CHARS = 200;
export const BUDGET_ITEM_KIND = "budget";

export type InboxPolicy = (event: AutomationRequestEvent) => Promise<AutomationRequestResult | undefined>;

export interface InboxOptions {
	root?: string;
	now?: () => number;
	/** Budget envelope directory used when a `budget` item is approved. */
	budgetDir?: string;
	/** Expiry scheduler for {@link awaitDecision}; returns a cancel function. Defaults to setTimeout. */
	schedule?: (fn: () => void, ms: number) => () => void;
}

export interface Decision {
	item: InboxItem;
	status: InboxItem["status"];
	approved: boolean;
}

/** On-disk item: the contract record plus kind-specific data (e.g. the budget raise target). */
interface StoredItem extends InboxItem {
	data?: BudgetItemData;
}

interface BudgetItemData {
	workflowId: string;
	reason: string;
	raiseTo?: number;
}

let policy: InboxPolicy | undefined;
const listeners = new Map<string, Set<(item: InboxItem) => void>>();

/** Install the extension policy hook, e.g. `ev => runner.emitAutomationRequest(ev)`; undefined clears it. */
export function setInboxPolicy(next: InboxPolicy | undefined): void {
	policy = next;
}

function now(opts?: InboxOptions): number {
	return (opts?.now ?? Date.now)();
}

function newItemId(t: number): string {
	return `inb-${t.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function itemFile(botId: BotId, itemId: string, root?: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(itemId) || itemId === "." || itemId === "..") {
		throw new Error(`Invalid inbox item id: ${itemId}`);
	}
	return path.join(openBotStore(root).paths(botId).inbox, `${itemId}.json`);
}

async function readItem(file: string): Promise<StoredItem | undefined> {
	try {
		return JSON.parse(await Bun.file(file).text()) as StoredItem;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

async function botIds(root?: string): Promise<BotId[]> {
	try {
		const entries = await fs.promises.readdir(root ?? botsRoot(), { withFileTypes: true });
		return entries.filter(e => e.isDirectory() && e.name.startsWith("bot-")).map(e => e.name);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
}

async function locate(itemId: string, root?: string): Promise<{ botId: BotId; file: string } | undefined> {
	for (const botId of await botIds(root)) {
		const file = itemFile(botId, itemId, root);
		if (await Bun.file(file).exists()) return { botId, file };
	}
	return undefined;
}

function publicItem(item: StoredItem): InboxItem {
	const { data: _data, ...rest } = item;
	return rest;
}

function notify(item: InboxItem): void {
	for (const fn of listeners.get(item.id) ?? []) fn(item);
}

/**
 * Settle a pending item under the bot lock. First settlement wins: a later call returns the recorded
 * item unchanged. Journals `approval_end` exactly once.
 */
async function settle(
	botId: BotId,
	file: string,
	status: Exclude<InboxItem["status"], "pending">,
	by: string,
	opts?: InboxOptions,
): Promise<{ item: StoredItem; changed: boolean }> {
	const result = await withBotLock(
		botId,
		async () => {
			const current = await readItem(file);
			if (!current) throw new Error(`Inbox item not found: ${path.basename(file, ".json")}`);
			if (current.status !== "pending") return { item: current, changed: false };
			const t = now(opts);
			// A decision arriving after expiry records the timeout instead.
			const final = status !== "timeout" && t >= current.expiresAt ? "timeout" : status;
			const next: StoredItem = {
				...current,
				status: final,
				decidedAt: t,
				decidedBy: final === "timeout" ? "timeout" : by,
			};
			await writeJsonAtomic(file, next);
			await appendBotEvent(
				botId,
				"approval_end",
				{ itemId: next.id, kind: next.kind, status: final, by: next.decidedBy },
				{ root: opts?.root, now: opts?.now },
			);
			return { item: next, changed: true };
		},
		opts?.root,
	);
	if (result.changed) {
		notify(publicItem(result.item));
		if (result.item.kind === BUDGET_ITEM_KIND && result.item.status === "approved") {
			await resumeFromBudget(botId, result.item, opts);
		}
	}
	return result;
}

/** Record a timeout if the item is pending past its expiry. */
async function expireIfDue(botId: BotId, file: string, item: StoredItem, opts?: InboxOptions): Promise<StoredItem> {
	if (item.status !== "pending" || now(opts) < item.expiresAt) return item;
	return (await settle(botId, file, "timeout", "timeout", opts)).item;
}

/** Open a pending item; an installed policy may decide it immediately. */
export async function openInboxItem(
	botId: BotId,
	input: { kind: string; title: string; effect: string; ttlMs: number; data?: BudgetItemData },
	opts?: InboxOptions,
): Promise<InboxItem> {
	const store = openBotStore(opts?.root);
	const bot = await store.get(botId);
	if (!bot) throw new Error(`Unknown bot: ${botId}`);
	const t = now(opts);
	const item: StoredItem = {
		id: newItemId(t),
		botId: bot.id,
		kind: input.kind,
		title: input.title.slice(0, MAX_TITLE_CHARS),
		effect: input.effect.slice(0, MAX_EFFECT_CHARS),
		createdAt: t,
		expiresAt: t + Math.max(0, input.ttlMs),
		status: "pending",
		...(input.data ? { data: input.data } : {}),
	};
	const file = itemFile(bot.id, item.id, opts?.root);
	await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await writeJsonAtomic(file, item);
	await appendBotEvent(
		bot.id,
		"approval_open",
		{
			itemId: item.id,
			kind: item.kind,
			title: item.title,
			effect: item.effect,
			effectTruncated: input.effect.length > MAX_EFFECT_CHARS,
			expiresAt: item.expiresAt,
		},
		{ root: opts?.root, now: opts?.now },
	);
	if (policy) {
		const answer = await policy({
			type: "automation_request",
			op: item.kind,
			sessionId: bot.sessionFile ?? bot.id,
			effect: item.effect,
		});
		if (answer?.decision === "allow" || answer?.decision === "deny") {
			const status = answer.decision === "allow" ? "approved" : "denied";
			return publicItem((await settle(bot.id, file, status, "policy", opts)).item);
		}
	}
	return publicItem(item);
}

/** Approve or deny a pending item. First decision wins; an expired item records `timeout`. */
export async function decide(itemId: string, approve: boolean, by: string, opts?: InboxOptions): Promise<InboxItem> {
	const found = await locate(itemId, opts?.root);
	if (!found) throw new Error(`Inbox item not found: ${itemId}`);
	const { item } = await settle(found.botId, found.file, approve ? "approved" : "denied", by, opts);
	return publicItem(item);
}

/** Read one item; a pending item past expiry is recorded as `timeout` first. */
export async function getInboxItem(itemId: string, opts?: InboxOptions): Promise<InboxItem | undefined> {
	const found = await locate(itemId, opts?.root);
	if (!found) return undefined;
	const item = await readItem(found.file);
	return item && publicItem(await expireIfDue(found.botId, found.file, item, opts));
}

async function botItems(botId: BotId, opts?: InboxOptions): Promise<StoredItem[]> {
	const dir = openBotStore(opts?.root).paths(botId).inbox;
	let names: string[];
	try {
		names = await fs.promises.readdir(dir);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const out: StoredItem[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = path.join(dir, name);
		const item = await readItem(file);
		if (item) out.push(await expireIfDue(botId, file, item, opts));
	}
	return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Every item of one bot (or all bots), oldest first; expired pending items are recorded as timeouts. */
export async function listInbox(botId?: BotId, opts?: InboxOptions): Promise<InboxItem[]> {
	const ids = botId ? [botId] : await botIds(opts?.root);
	const all: StoredItem[] = [];
	for (const id of ids) all.push(...(await botItems(id, opts)));
	return all.sort((a, b) => a.createdAt - b.createdAt).map(publicItem);
}

/** Pending items, oldest first. */
export async function pending(botId?: BotId, opts?: InboxOptions): Promise<InboxItem[]> {
	return (await listInbox(botId, opts)).filter(i => i.status === "pending");
}

/** Record timeouts for every expired pending item (supervisor sweep). */
export async function expireDue(opts?: InboxOptions): Promise<void> {
	await listInbox(undefined, opts);
}

/**
 * Resolve once the item is decided or times out (timeout = not approved). Decisions from this process
 * notify directly; decisions written by another process (CLI) are seen through a file watch.
 * Aborting rejects without deciding the item.
 */
export async function awaitDecision(itemId: string, signal?: AbortSignal, opts?: InboxOptions): Promise<Decision> {
	const found = await locate(itemId, opts?.root);
	if (!found) throw new Error(`Inbox item not found: ${itemId}`);
	const { botId, file } = found;
	const toDecision = (item: InboxItem): Decision => ({
		item,
		status: item.status,
		approved: item.status === "approved",
	});
	const initial = await readItem(file);
	if (!initial) throw new Error(`Inbox item not found: ${itemId}`);
	const checked = await expireIfDue(botId, file, initial, opts);
	if (checked.status !== "pending") return toDecision(publicItem(checked));
	signal?.throwIfAborted();

	const { promise, resolve, reject } = Promise.withResolvers<Decision>();
	let set = listeners.get(itemId);
	if (!set) listeners.set(itemId, (set = new Set()));
	const onItem = (item: InboxItem) => {
		if (item.status !== "pending") resolve(toDecision(item));
	};
	set.add(onItem);
	const recheck = () => {
		readItem(file)
			.then(item => (item ? expireIfDue(botId, file, item, opts) : undefined))
			.then(item => item && onItem(publicItem(item)), reject);
	};
	const delay = Math.max(0, checked.expiresAt - now(opts));
	const cancelTimer = opts?.schedule
		? opts.schedule(recheck, delay)
		: (() => {
				const timer = setTimeout(recheck, delay);
				return () => clearTimeout(timer);
			})();
	let watcher: fs.FSWatcher | undefined;
	try {
		watcher = fs.watch(path.dirname(file), (_event, name) => {
			if (name === path.basename(file)) recheck();
		});
	} catch {
		// No watch support: in-process notify and the expiry timer still settle the wait.
	}
	const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await promise;
	} finally {
		cancelTimer();
		watcher?.close();
		signal?.removeEventListener("abort", onAbort);
		set.delete(onItem);
		if (set.size === 0) listeners.delete(itemId);
	}
}

async function setBotState(botId: BotId, state: BotRecord["state"], root?: string): Promise<void> {
	const store = openBotStore(root);
	for (let attempt = 0; ; attempt++) {
		const bot = await store.get(botId);
		if (!bot) throw new Error(`Unknown bot: ${botId}`);
		if (bot.state === state) return;
		try {
			await store.update(botId, { state }, bot.revision);
			return;
		} catch (err) {
			if (attempt >= 2 || !(err instanceof RevisionConflict)) throw err;
		}
	}
}

/**
 * A run was refused for budget (`budget_exhausted`, cost cap): pause the bot and open a `budget` item.
 * Approving it raises the bot's envelope (to `raiseTo`, default double the current ceiling) and resumes.
 */
export async function pauseForBudget(
	botId: BotId,
	input: { reason: string; raiseTo?: number; ttlMs?: number },
	opts?: InboxOptions,
): Promise<InboxItem> {
	const bot = await openBotStore(opts?.root).get(botId);
	if (!bot) throw new Error(`Unknown bot: ${botId}`);
	if (!bot.workflowId) throw new Error(`Bot ${bot.name} has no budget envelope`);
	await setBotState(bot.id, "paused", opts?.root);
	await appendBotEvent(
		bot.id,
		"budget_pause",
		{ workflowId: bot.workflowId, reason: input.reason, raiseTo: input.raiseTo },
		{ root: opts?.root, now: opts?.now },
	);
	const target = input.raiseTo === undefined ? "double the current ceiling" : String(input.raiseTo);
	return openInboxItem(
		bot.id,
		{
			kind: BUDGET_ITEM_KIND,
			title: `Budget for ${bot.name} refused a run`,
			effect: `Raise budget ${bot.workflowId} to ${target} and resume ${bot.name} (refused: ${input.reason})`,
			ttlMs: input.ttlMs ?? 7 * 24 * 60 * 60_000,
			data: { workflowId: bot.workflowId, reason: input.reason, raiseTo: input.raiseTo },
		},
		opts,
	);
}

async function resumeFromBudget(botId: BotId, item: StoredItem, opts?: InboxOptions): Promise<void> {
	const data = item.data;
	if (!data) return;
	const dir = opts?.budgetDir ?? budgetsDir();
	try {
		const current = await readEnvelope(data.workflowId, dir);
		if (current.state !== "known") throw new Error(`Budget envelope ${data.workflowId} is ${current.reason}`);
		const ceiling = data.raiseTo ?? current.envelope.ceiling * 2;
		// The inbox approval is the owner decision: spend it once for this raise.
		let spent = false;
		const ledger = {
			consume: (approvalId: string, kind: string) => {
				if (spent || approvalId !== item.id || kind !== BUDGET_RAISE_KIND) return false;
				spent = true;
				return true;
			},
		};
		await raiseEnvelope(data.workflowId, ceiling, { approvalId: item.id }, ledger, dir);
		await setBotState(botId, "idle", opts?.root);
		await appendBotEvent(
			botId,
			"budget_pause",
			{ workflowId: data.workflowId, resumed: true, ceiling, itemId: item.id },
			{ root: opts?.root, now: opts?.now },
		);
	} catch (err) {
		await appendBotEvent(
			botId,
			"budget_pause",
			{ workflowId: data.workflowId, resumed: false, itemId: item.id, error: String(err) },
			{ root: opts?.root, now: opts?.now },
		);
		throw err;
	}
}
