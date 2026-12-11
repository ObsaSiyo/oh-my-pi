/**
 * Event triggers for routines (D6): file change, git push (ref polling), webhook, inbound message.
 *
 * Each event maps to a deterministic key, and the wake request id is derived from it, so one
 * event enqueues exactly one wake no matter how many times it is observed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { RoutineStore } from "./routines";
import type { BotId, RoutineRecord, TriggerSpec, WakeRecord } from "./types";

export interface TriggerContext {
	routines: RoutineStore;
	now?: () => number;
}

type TriggerRoutine<K extends TriggerSpec["kind"]> = RoutineRecord & {
	schedule: { kind: "trigger"; trigger: Extract<TriggerSpec, { kind: K }> };
};

function triggerRoutines<K extends TriggerSpec["kind"]>(
	ctx: TriggerContext,
	kind: K,
	botId?: BotId,
): TriggerRoutine<K>[] {
	return ctx.routines
		.listRoutines(botId)
		.filter(
			(r): r is TriggerRoutine<K> => r.enabled && r.schedule.kind === "trigger" && r.schedule.trigger.kind === kind,
		);
}

function fileStamp(file: string): string {
	try {
		const st = fs.statSync(file);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return "absent";
	}
}

function readText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8").trim();
	} catch {
		return undefined;
	}
}

/** Commit sha of `branch` (default: the branch HEAD points at) in a work tree or bare repo. */
export function resolveGitRef(repo: string, branch?: string): string | undefined {
	const gitDir = fs.existsSync(path.join(repo, ".git")) ? path.join(repo, ".git") : repo;
	let ref = branch ? `refs/heads/${branch}` : undefined;
	if (!ref) {
		const head = readText(path.join(gitDir, "HEAD"));
		if (!head) return undefined;
		if (!head.startsWith("ref: ")) return head;
		ref = head.slice(5);
	}
	const loose = readText(path.join(gitDir, ref));
	if (loose) return loose;
	for (const line of (readText(path.join(gitDir, "packed-refs")) ?? "").split("\n")) {
		const [sha, name] = line.split(" ");
		if (name === ref) return sha;
	}
	return undefined;
}

/**
 * Check file and git-push triggers once. The first observation of a routine only records a
 * baseline; each later change enqueues one wake keyed by the new stamp or sha.
 */
export function pollTriggers(ctx: TriggerContext): WakeRecord[] {
	const now = (ctx.now ?? Date.now)();
	const out: WakeRecord[] = [];
	const check = (routine: RoutineRecord, stamp: string, label: string) => {
		const prev = ctx.routines.getTriggerState(routine);
		if (prev === stamp) return;
		ctx.routines.setTriggerState(routine, stamp);
		if (prev === undefined) return;
		out.push(ctx.routines.enqueueRun(routine, stamp, now, `${routine.prompt}\n\nTrigger: ${label}`));
	};
	for (const r of triggerRoutines(ctx, "file")) {
		const t = r.schedule.trigger;
		check(r, `file:${fileStamp(t.path)}`, `file changed: ${t.path}`);
	}
	for (const r of triggerRoutines(ctx, "git_push")) {
		const t = r.schedule.trigger;
		const sha = resolveGitRef(t.repo, t.branch);
		if (sha) check(r, `git:${sha}`, `push to ${t.repo}${t.branch ? ` (${t.branch})` : ""}: ${sha}`);
	}
	return out;
}

/** Webhook names a bot (or every bot) has registered, for the HTTP adapter. */
export function webhookNames(ctx: TriggerContext, botId?: BotId): Array<{ botId: BotId; name: string }> {
	return triggerRoutines(ctx, "webhook", botId).map(r => ({ botId: r.botId, name: r.schedule.trigger.name }));
}

/** Webhook hit: one wake per request id; `undefined` when no enabled routine owns `name`. */
export function fireWebhook(
	ctx: TriggerContext,
	botId: BotId,
	name: string,
	opts: { payload?: unknown; requestId?: string } = {},
): WakeRecord | undefined {
	const routine = triggerRoutines(ctx, "webhook", botId).find(r => r.schedule.trigger.name === name);
	if (!routine) return undefined;
	const now = (ctx.now ?? Date.now)();
	const key = `webhook:${opts.requestId ?? `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`}`;
	const body = opts.payload === undefined ? "" : `\n\nPayload:\n${JSON.stringify(opts.payload, null, 2)}`;
	return ctx.routines.enqueueRun(routine, key, now, `${routine.prompt}\n\nWebhook: ${name}${body}`);
}

/** Inbound message: one wake per matching routine per message id. */
export function fireMessage(
	ctx: TriggerContext,
	botId: BotId,
	msg: { id: string; from: string; text: string },
): WakeRecord[] {
	const now = (ctx.now ?? Date.now)();
	return triggerRoutines(ctx, "message", botId)
		.filter(r => r.schedule.trigger.from === undefined || r.schedule.trigger.from === msg.from)
		.map(r =>
			ctx.routines.enqueueRun(r, `message:${msg.id}`, now, `${r.prompt}\n\nMessage from ${msg.from}:\n${msg.text}`),
		);
}

/**
 * Poll file and git triggers every `intervalMs`, reporting enqueued wakes to `onFire`.
 * Returns a stop function.
 */
export function startTriggers(
	ctx: TriggerContext,
	onFire: (wakes: WakeRecord[]) => void,
	opts: { intervalMs?: number } = {},
): () => void {
	const tick = () => {
		const wakes = pollTriggers(ctx);
		if (wakes.length > 0) onFire(wakes);
	};
	tick();
	const timer = setInterval(tick, opts.intervalMs ?? 5_000);
	return () => clearInterval(timer);
}
