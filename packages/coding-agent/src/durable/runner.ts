/**
 * Durable-agent supervisor loop (D4, D7, D9).
 *
 * On a timer to the wake queue's `nextDueAt()` it takes due wakes and, per bot, runs
 * `omp --mode rpc` in the bot's workspace resuming its session with the automation endpoint on
 * (`set_automation`), and delivers the wake through that endpoint's `queue_prompt` with the wake's
 * requestId (the endpoint dedupes it within the child's life; the delivered ledger across
 * restarts). The endpoint's own confirmation for that request comes back to this RPC client and is
 * approved here; every other confirmation goes to the inbox. A refusal that had no effect (busy,
 * stale session, endpoint not up yet) puts the wake back with backoff; a denial fails it. A child
 * that dies mid-run interrupts the run: the wake fails for good and is never retried. An idle
 * child is closed after `idleMs`. One run per bot; at most `concurrency` runs overall.
 *
 * The loop is host-agnostic: the daemon `bots` module and `omp automation serve` inject spawn/adopt,
 * clock and timers. Children survive a daemon re-exec through {@link Supervisor.detach}'s snapshot.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord, prompt, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { type AutomationRequest, type AutomationResult, requestAutomation } from "../automation/local-endpoint";
import { evaluateAdmission } from "../budget/admission";
import type { ChildSpawn, ManagedChild, ManagedChildState } from "../daemon/module";
import todoSteerPrompt from "../prompts/durable/todo-steer.md" with { type: "text" };
import unattendedTemplate from "../prompts/durable/unattended.md" with { type: "text" };
import { defaultCollabDeps, defaultSurfaceDeps } from "./cli/surfaces";
import { enqueueGoalResume } from "./goals";
import { bundledModels, envelopePolicy, frugalConfigText } from "../budget/frugal";
import { readEnvelope } from "../budget/envelope-store";
import { cfgModelRoles } from "../config/model-settings";
import { Settings } from "../config/settings";
import { botPolicy, migrateBotEnvelopes } from "./cap";
import { clearBotHost, writeBotHost } from "./hosts";
import { readAdapterConfig, startHttpAdapter } from "./http-adapter";
import { awaitDecision, decide, expireDue, openInboxItem, pauseForBudget, pending } from "./inbox";
import { memoryContext } from "./memory";
import { openRoutineStore } from "./routines";
import {
	appendBotEvent,
	type BotPatch,
	botBudgetsDir,
	botsRoot,
	ensurePrivateDir,
	openBotStore,
	readBotEvents,
	readJson,
	RevisionConflict,
	writeJsonAtomic,
} from "./store";
import { statusRows } from "./surfaces";
import { fireWebhook, startTriggers } from "./triggers";
import {
	AUTO_REVIEW,
	type BotEvent,
	type BotEventType,
	type BotId,
	type BotRecord,
	botAutonomy,
	type InboxItem,
	type WakeRecord,
} from "./types";
import { type CompletionSignal, TodoWatch } from "./todo-watch";
import { fillSubagentUsage } from "./subagent-usage";
import { blockingSubagents, type RunUsage, readSubagentRows, sessionTreeUsage, usageDelta } from "./usage";
import { openWakeQueue } from "./wakes";

export const DEFAULT_CONCURRENCY = 2;
/** Steers per run while todos stay open (D26). */
export const DEFAULT_MAX_CONTINUE = 3;
export const DEFAULT_IDLE_MS = 5 * 60_000;
/** Longest sleep between ticks, so wakes enqueued by other processes are picked up. */
export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60_000;

const UI_METHODS_NEEDING_REPLY: Record<string, true> = {
	select: true,
	input: true,
	editor: true,
	ask: true,
	form: true,
};
const UPDATE_ATTEMPTS = 5;
const MAX_EFFECT_CHARS = 4000;
/** Deliveries refused without effect before the wake fails for good. */
export const MAX_DELIVERY_ATTEMPTS = 6;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Title of the endpoint's own `queue_prompt` confirmation (src/automation/host.ts). */
const QUEUE_PROMPT_CONFIRM_TITLE = "Automation: send prompt?";
/** Long-poll of the child's journal while a run is in flight (the endpoint caps it at 30 s). */
const TODO_WATCH_WAIT_MS = 25_000;
const TODO_WATCH_PAGE = 200;
/** How long a fresh child gets to publish its automation endpoint, and the poll step. */
export const ENDPOINT_WAIT_MS = 60_000;
const ENDPOINT_POLL_MS = 250;
/** Endpoint refusals that guarantee the prompt was not taken, so a later retry acts at most once. */
/** Routine-driven wakes keep the bot's own small session; every other source starts a new one. */
const REUSE_SOURCES: Record<string, true> = { routine: true, schedule: true, loop: true };
/** Cap on the previous run's final text carried into a fresh session. */
const MAX_SUMMARY_BYTES = 1536;

function clipSummary(text: string): string {
	const buf = Buffer.from(text, "utf8");
	return buf.length <= MAX_SUMMARY_BYTES ? text : `${buf.subarray(0, MAX_SUMMARY_BYTES).toString("utf8")}…`;
}

const RETRYABLE_ERRORS: Record<string, true> = { busy: true, stale_session: true, unavailable: true };

export interface BotRegistry {
	get(id: BotId): BotRecord | undefined | Promise<BotRecord | undefined>;
	update(id: BotId, patch: BotPatch, expectedRevision: number): BotRecord | Promise<BotRecord>;
}

export interface WakeSource {
	reload?(): void;
	dueWakes(now: number): WakeRecord[] | Promise<WakeRecord[]>;
	markDelivering(id: string): unknown;
	markDelivered(id: string): unknown;
	markFailed(id: string, err: unknown, final?: boolean, retryAt?: number): unknown;
	nextDueAt(): number | undefined | Promise<number | undefined>;
	/** Every wake (any status), to settle ones a dead supervisor left `delivering`. */
	list(botId?: BotId): WakeRecord[] | Promise<WakeRecord[]>;
}

export interface SupervisorDeps {
	now(): number;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	spawn(spec: ChildSpawn): ManagedChild;
	/** Re-attach to a child after a host re-exec; absent when the host cannot (`omp automation serve`). */
	adoptChild?(state: ManagedChildState): ManagedChild | undefined;
	/** How to run omp: the executable and the args before `--mode rpc`. */
	command: { application: string; args: string[] };
	/** Complete child environment. */
	env: Record<string, string>;
	bots: BotRegistry;
	journal(botId: BotId, type: BotEventType, data: Record<string, unknown>): void | Promise<void>;
	/** One request to the automation endpoint of the child with `pid`; rejects when none answers. */
	automation(pid: number, request: AutomationRequest & { requestId?: string }): Promise<AutomationResult<unknown>>;
	/** Where `--bot` finds a running bot's endpoint; absent in tests. */
	hosts?: {
		set(botId: BotId, host: { pid: number; sessionId: string }): void | Promise<void>;
		clear(botId: BotId): void | Promise<void>;
	};
	wakes: WakeSource;
	inbox: {
		openInboxItem(
			botId: BotId,
			input: { kind: string; title: string; effect: string; ttlMs: number },
		): InboxItem | Promise<InboxItem>;
		awaitDecision(id: string, signal: AbortSignal): Promise<{ approved: boolean }>;
	};
	/** The bot's memory context block for the unattended directive; absent: none. */
	memory?(botId: BotId): Promise<string>;
	/**
	 * Budget gate: a refusal reason stops the run instead. Full autonomy pauses the bot with the reason
	 * (`budget_stop`); supervised calls `pause` (which opens a `budget` inbox item).
	 */
	budget?: {
		refusal(bot: BotRecord): Promise<string | undefined>;
		pause(botId: BotId, reason: string): Promise<void>;
	};
	concurrency?: number;
	idleMs?: number;
	/** Wait for a fresh child's endpoint before the first delivery (ms); default {@link ENDPOINT_WAIT_MS}. */
	endpointWaitMs?: number;
	/** Pause between endpoint polls. */
	sleep(ms: number): Promise<void>;
	pollMs?: number;
	approvalTtlMs?: number;
	/** Each tick before taking wakes: fire due routines, expire inbox items. */
	beforeTick?(now: number): void | Promise<void>;
	/** Long-lived side services (HTTP adapter, triggers); returns their stop. */
	startServices?(): Promise<() => void | Promise<void>>;
	/** The bot's journal (newest last), to tell blocking subagents from background ones. */
	readEvents?(botId: BotId): Promise<BotEvent[]>;
	/** HEAD of the bot's workspace at run start (`run_start.head`), so surfaces count the run's commits. */
	/** Path of a `--config` overlay putting the bot on the cheapest capable model (B8); absent: none. */
	frugalConfig?(bot: BotRecord): Promise<string | undefined>;
	headSha?(cwd: string): Promise<string | undefined>;
	/** A batch of the run's journal was checked for stale todos (`steered`: the signal steered for). Tests. */
	onTodoBatch?(botId: BotId, steered: CompletionSignal | undefined): void;
	/** `agent_end` of a run was decided: steered again (`continue`) or let end (D26). Tests. */
	onContinuation?(botId: BotId, decision: "continue" | "end"): void;
	/** The set of child pids changed (daemon board). */
	onChange?(): void;
}

export interface RunOutcome {
	/** `retry`: the endpoint refused without effect; the wake is pending again for a later tick. */
	status: "completed" | "interrupted" | "failed" | "retry" | "incomplete";
	error?: string;
	/** Todo items still open when the run ended `incomplete`. */
	open?: string[];
}

export interface RunHandle {
	botId: BotId;
	wakeId: string;
	done: Promise<RunOutcome>;
}

export interface SupervisorSnapshot {
	sessions: Array<{ botId: BotId; child: ManagedChildState; run?: { wakeId: string; requestId: string } }>;
}

interface Run {
	wakeId: string;
	requestId: string;
	ended: boolean;
	result: PromiseWithResolvers<RunOutcome>;
	/** Tokens and cost of this run, and the session's cumulative total at its end. */
	usage?: { run: RunUsage; session: RunUsage; inclSubagents: boolean };
	/** The run's final assistant text, one bounded line. */
	summary?: string;
	/** Steers sent because todos were still open at `agent_end`. */
	continuations: number;
	/** An `agent_end` is being judged. */
	judging?: boolean;
	/** Open todo items the run ended with, past the continuation limit. */
	open?: string[];
}

interface Session {
	botId: BotId;
	child: ManagedChild;
	run?: Run;
	idleTimer?: unknown;
	ui: AbortController;
	stateRequest?: string;
	/** The session tree's cumulative usage when the current run was delivered; absent when unknown. */
	statsBaseline?: RunUsage;
	/** requestId of the wake whose `queue_prompt` awaits the endpoint's answer. */
	delivering?: string;
	/** Todo steers awaiting the endpoint's answer (their confirmation is the supervisor's own). */
	steering: number;
	/** The child's session id, from the endpoint's `status`. */
	sessionId?: string;
	closed: boolean;
	/** Handed to a successor host: ignore its output and exit. */
	detached?: boolean;
}

export class Supervisor {
	readonly #deps: SupervisorDeps;
	readonly #sessions = new Map<BotId, Session>();
	#restore: SupervisorSnapshot | undefined;
	#timer: unknown;
	#ticking: Promise<RunHandle[]> = Promise.resolve([]);
	#stopped = false;
	#seq = 0;
	#stopServices: (() => void | Promise<void>) | undefined;

	constructor(deps: SupervisorDeps, restore?: SupervisorSnapshot) {
		this.#deps = deps;
		this.#restore = restore;
	}

	get #concurrency(): number {
		return this.#deps.concurrency ?? DEFAULT_CONCURRENCY;
	}

	/** Re-adopt children from the snapshot, settle runs whose child is gone, and start the timer. */
	async start(): Promise<RunHandle[]> {
		const restored: RunHandle[] = [];
		const snapshot = this.#restore;
		this.#restore = undefined;
		for (const entry of snapshot?.sessions ?? []) {
			const child = this.#deps.adoptChild?.(entry.child);
			if (!child) {
				if (entry.run) await this.#interrupt(entry.botId, entry.run, "supervisor restarted without the child");
				continue;
			}
			const session = this.#attach(entry.botId, child);
			if (entry.run) {
				const run = newRun(entry.run.wakeId, entry.run.requestId);
				session.run = run;
				restored.push({ botId: entry.botId, wakeId: run.wakeId, done: run.result.promise });
			} else this.#armIdle(session);
		}
		// Left `delivering` by a supervisor that died with its child (serve mode keeps no snapshot):
		// the run may have had effects, so it is interrupted, never redelivered.
		for (const wake of await this.#deps.wakes.list()) {
			if (wake.status !== "delivering" || this.#sessions.get(wake.botId)?.run?.wakeId === wake.id) continue;
			await this.#interrupt(
				wake.botId,
				{ wakeId: wake.id, requestId: wake.requestId },
				"supervisor restarted; the run's child is gone",
			);
		}
		this.#stopServices = await this.#deps.startServices?.();
		await this.#schedule();
		return restored;
	}

	/** Deliver every due wake that a free slot and an unpaused, unbusy bot allow. */
	tick(): Promise<RunHandle[]> {
		const next = this.#ticking.then(() => this.#tick());
		this.#ticking = next.catch(() => []);
		return next;
	}

	async #tick(): Promise<RunHandle[]> {
		if (this.#stopped) return [];
		const { wakes } = this.#deps;
		this.#deps.wakes.reload?.();
		await this.#deps.beforeTick?.(this.#deps.now());
		const started: RunHandle[] = [];
		for (const wake of await wakes.dueWakes(this.#deps.now())) {
			if (this.#activeRuns() >= this.#concurrency) break;
			if (this.#sessions.get(wake.botId)?.run) continue;
			const bot = await this.#deps.bots.get(wake.botId);
			if (!bot || bot.state === "paused") continue;
			const refusal = await this.#deps.budget?.refusal(bot);
			if (refusal) {
				if (botAutonomy(bot) === "full") await this.#budgetStop(bot, refusal);
				else await this.#deps.budget?.pause(bot.id, refusal);
				continue;
			}
			started.push(await this.#startRun(bot, wake));
		}
		await this.#schedule();
		return started;
	}

	/** Full autonomy: no inbox item; the bot pauses with the reason until the owner hands it back. */
	async #budgetStop(bot: BotRecord, reason: string): Promise<void> {
		await this.#deps.journal(bot.id, "budget_stop", { workflowId: bot.workflowId, reason });
		await this.#updateBot(bot.id, { state: "paused", pausedReason: `budget: ${reason}` });
	}

	#activeRuns(): number {
		let n = 0;
		for (const session of this.#sessions.values()) if (session.run) n++;
		return n;
	}

	async #schedule(delay?: number): Promise<void> {
		if (this.#stopped) return;
		if (this.#timer !== undefined) this.#deps.clearTimer(this.#timer);
		const poll = this.#deps.pollMs ?? DEFAULT_POLL_MS;
		if (delay === undefined) {
			const next = await this.#deps.wakes.nextDueAt();
			delay = next === undefined ? poll : Math.min(poll, Math.max(0, next - this.#deps.now()));
		}
		this.#timer = this.#deps.setTimer(() => {
			this.#timer = undefined;
			void this.tick();
		}, delay);
	}

	async #startRun(bot: BotRecord, wake: WakeRecord): Promise<RunHandle> {
		this.#deps.wakes.markDelivering(wake.id);
		let session = this.#sessions.get(bot.id);
		if (session && session.idleTimer !== undefined) {
			this.#deps.clearTimer(session.idleTimer);
			session.idleTimer = undefined;
		}
		const fresh = (bot.session ?? "fresh") === "fresh" && !REUSE_SOURCES[wake.source.kind];
		if (session && fresh) {
			// A new task never inherits the idle child's grown context.
			this.#sessions.delete(bot.id);
			this.#detach(session);
			session = undefined;
		}
		if (!session) {
			session = this.#attach(bot.id, this.#deps.spawn(await this.#spawnSpec(bot, fresh)));
			send(session, { id: `automation-${++this.#seq}`, type: "set_automation", enabled: true });
		}
		const run = newRun(wake.id, wake.requestId);
		session.run = run;
		const head = await this.#deps.headSha?.(bot.cwd).catch(() => undefined);
		await this.#deps.journal(bot.id, "run_start", {
			wakeId: wake.id,
			requestId: wake.requestId,
			source: wake.source,
			pid: session.child.pid,
			...(head ? { head } : {}),
		});
		await this.#updateBot(bot.id, { state: "running" });
		await this.#deliver(session, run, wake);
		return { botId: bot.id, wakeId: wake.id, done: run.result.promise };
	}

	/** Hand the wake to the child's automation endpoint; settle the run unless the prompt was taken. */
	async #deliver(session: Session, run: Run, wake: WakeRecord): Promise<void> {
		const pid = session.child.pid;
		const ask = (request: AutomationRequest & { requestId?: string }) =>
			this.#deps
				.automation(pid, request)
				.catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
		let result: AutomationResult<unknown> | Error;
		session.delivering = wake.requestId;
		try {
			// Nothing is sent before status answers, so its failure (endpoint not up yet) had no effect.
			// A cold child publishes its endpoint a moment after it starts: wait for it rather than
			// journaling a retry on every cold start.
			let status = await ask({ op: "status" });
			const give = this.#deps.endpointWaitMs ?? ENDPOINT_WAIT_MS;
			const down = (r: AutomationResult<unknown> | Error): boolean =>
				r instanceof Error || (!r.ok && r.error === "unavailable");
			for (let waited = 0; down(status) && waited < give && session.run === run && !session.closed;) {
				const step = Math.min(ENDPOINT_POLL_MS, give - waited);
				await this.#deps.sleep(step);
				waited += step;
				status = await ask({ op: "status" });
			}
			const sessionId =
				!(status instanceof Error) && status.ok && isRecord(status.value) ? status.value.sessionId : undefined;
			if (typeof sessionId === "string") {
				session.sessionId = sessionId;
				await this.#deps.hosts?.set(session.botId, { pid, sessionId });
				// The run's baseline: the session tree's total before its prompt goes in.
				const baseline = await this.#sessionUsage(session);
				session.statsBaseline = baseline?.usage;
				if (baseline)
					await this.#deps.journal(session.botId, "run_baseline", {
						wakeId: wake.id,
						sessionUsage: baseline.usage,
						...(baseline.inclSubagents ? { inclSubagents: true } : {}),
					});
				const request = { op: "queue_prompt", sessionId, prompt: wake.prompt, requestId: wake.requestId };
				result = await ask(request);
				// Outcome unknown: re-send while the host lives (its dedupe replays the first answer).
				if (result instanceof Error && session.run === run && !((await ask({ op: "status" })) instanceof Error))
					result = await ask(request);
			} else if (status instanceof Error) result = { ok: false, error: "unavailable", message: status.message };
			else if (status.ok)
				result = { ok: false, error: "unavailable", message: "automation status had no sessionId" };
			else result = status;
		} finally {
			session.delivering = undefined;
		}
		if (session.run !== run) return;
		if (result instanceof Error) {
			// The host stopped answering after the prompt may have been taken: end it, which
			// interrupts the run (never redelivered).
			session.child.kill();
			return;
		}
		if (result.ok) {
			const value = result.value;
			const after = isRecord(value) && typeof value.afterSequence === "number" ? value.afterSequence : 0;
			void this.#watchTodos(session, run, after);
			return;
		}
		const error = `${result.error}: ${result.message}`;
		if (RETRYABLE_ERRORS[result.error] && wake.attempts + 1 < MAX_DELIVERY_ATTEMPTS) {
			const retryAt = this.#deps.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** wake.attempts);
			await this.#finish(session, run, { status: "retry", error }, undefined, retryAt);
		} else await this.#finish(session, run, { status: "failed", error });
	}

	/**
	 * While `run` is in flight, read the child's journal and steer the bot to update its todo panel
	 * when it finishes work (commit, task card, subagent or job end) without doing so ({@link TodoWatch}).
	 */
	async #watchTodos(session: Session, run: Run, after: number): Promise<void> {
		const watch = new TodoWatch();
		const live = () => session.run === run && !run.ended && !session.closed;
		let cursor = after;
		let steers = 0;
		while (live()) {
			let result: AutomationResult<unknown>;
			try {
				result = await this.#deps.automation(session.child.pid, {
					op: "events",
					after: cursor,
					limit: TODO_WATCH_PAGE,
					waitMs: TODO_WATCH_WAIT_MS,
				});
			} catch {
				return;
			}
			if (!live() || !result.ok || !isRecord(result.value)) return;
			const value = result.value;
			if (typeof value.sequence === "number") cursor = value.sequence;
			if (!Array.isArray(value.events)) continue;
			for (const event of value.events) if (isFrame(event)) watch.observe(event);
			const due = watch.flush();
			if (due) await this.#steerTodos(session, run, due, ++steers);
			this.#deps.onTodoBatch?.(session.botId, due);
		}
	}

	/** D26: at `agent_end`, steer the session while todos are open, up to the bot's limit; else end the run. */
	async #judgeEnd(session: Session, run: Run): Promise<void> {
		let decision: "continue" | "end" = "end";
		try {
			const open = await this.#openTodos(session, run);
			if (open.length > 0) {
				const limit = (await this.#deps.bots.get(session.botId))?.maxContinue ?? DEFAULT_MAX_CONTINUE;
				if (run.continuations < limit) {
					run.continuations++;
					if (await this.#steerContinue(session, run, open)) decision = "continue";
				} else run.open = open;
			}
		} catch {
			// Unreadable todos or a gone child: the run ends as it would have.
		}
		run.judging = false;
		if (decision === "continue" || run.open)
			await this.#deps.journal(session.botId, "continue", { wakeId: run.wakeId, decision, n: run.continuations });
		this.#deps.onContinuation?.(session.botId, decision);
		if (decision === "continue" || run.ended || session.run !== run) return;
		run.ended = true;
		// Usage first, then state (whose reply settles the run).
		void this.#endUsage(session, run);
	}

	/** Open todo items of a run that may still continue; none after a budget stop, stop request or takeover. */
	async #openTodos(session: Session, run: Run): Promise<string[]> {
		if (session.closed || session.run !== run || !session.sessionId) return [];
		const bot = await this.#deps.bots.get(session.botId);
		if (!bot || bot.state === "paused") return [];
		const result = await this.#deps.automation(session.child.pid, { op: "todos" });
		if (!result.ok || !isRecord(result.value) || !Array.isArray(result.value.phases)) return [];
		const open: string[] = [];
		for (const phase of result.value.phases) {
			if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
			for (const task of phase.tasks) {
				if (!isRecord(task)) continue;
				const status = String(task.status ?? "pending");
				if (status === "completed" || status === "abandoned") continue;
				if (status === "blocked" && typeof task.reason === "string" && task.reason.trim()) continue;
				open.push(String(task.content ?? "").replace(/\s+/g, " ").trim());
			}
		}
		return open;
	}

	async #steerContinue(session: Session, run: Run, open: string[]): Promise<boolean> {
		const requestId = `${run.requestId}:continue-${run.continuations}`;
		session.steering++;
		try {
			const result = await this.#deps.automation(session.child.pid, {
				op: "queue_prompt",
				sessionId: session.sessionId,
				prompt: `Your todo list still has open items: ${open.join("; ")}. Continue until all are done, or mark one blocked with the exact reason.`,
				mode: "steer",
				requestId,
			});
			return result.ok;
		} finally {
			session.steering--;
		}
	}

	async #steerTodos(session: Session, run: Run, signal: CompletionSignal, n: number): Promise<void> {
		if (!session.sessionId) return;
		const requestId = `${run.requestId}:todo-steer-${n}`;
		let ok = false;
		session.steering++;
		try {
			const result = await this.#deps.automation(session.child.pid, {
				op: "queue_prompt",
				sessionId: session.sessionId,
				prompt: todoSteerPrompt.trim(),
				mode: "steer",
				requestId,
			});
			ok = result.ok;
		} catch {
			// The child went away; the run's own end settles it.
		} finally {
			session.steering--;
		}
		await this.#deps.journal(session.botId, "todo_steer", { wakeId: run.wakeId, requestId, signal, ok });
	}

	async #spawnSpec(bot: BotRecord, fresh = false): Promise<ChildSpawn> {
		const args = [...this.#deps.command.args, "--mode", "rpc"];
		if (bot.sessionFile && !fresh) args.push("--session", bot.sessionFile);
		if (bot.model) args.push("--model", bot.model);
		else {
			const config = await this.#deps.frugalConfig?.(bot);
			if (config) args.push("--config", config);
		}
		if (bot.thinking) args.push("--thinking", bot.thinking);
		args.push("--append-system-prompt", await this.#directive(bot, fresh));
		return {
			application: this.#deps.command.application,
			args,
			cwd: bot.cwd,
			// The child links its session (and so its subagents) to the bot's envelope: every run is charged to it.
			env: {
				...this.#deps.env,
				OMP_BOT_ID: bot.id,
				...(bot.workflowId ? { OMP_BOT_WORKFLOW_ID: bot.workflowId } : {}),
			},
		};
	}

	/** The unattended directive every supervised run carries (role, grant, memory), bounded by their caps. */
	async #directive(bot: BotRecord, fresh = false): Promise<string> {
		return prompt.render(unattendedTemplate, {
			name: bot.name,
			role: bot.role,
			workflowId: bot.workflowId ?? "",
			skills: (bot.skills ?? []).join(", "),
			frugal: botPolicy(bot) === "frugal" ? "yes" : "",
			memory: (await this.#deps.memory?.(bot.id)) ?? "",
			previous: fresh ? clipSummary(bot.lastSummary ?? "") : "",
		});
	}

	#attach(botId: BotId, child: ManagedChild): Session {
		const session: Session = { botId, child, ui: new AbortController(), closed: false, steering: 0 };
		this.#sessions.set(botId, session);
		const decoder = new TextDecoder();
		let buffer = "";
		child.onStdout(chunk => {
			if (session.detached) return;
			buffer += decoder.decode(chunk, { stream: true });
			for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let frame: unknown;
				try {
					frame = JSON.parse(line);
				} catch {
					continue;
				}
				if (isFrame(frame)) void this.#onFrame(session, frame);
			}
		});
		child.onStderr(() => {});
		void child.exited.then(exit => this.#onExit(session, exit.exitCode, exit.signal));
		this.#deps.onChange?.();
		return session;
	}

	/**
	 * The session tree's cumulative usage from the child's endpoint: `status` stats, plus the
	 * `subagents` rows when the host's stats predate `subagentTree` ({@link sessionTreeUsage}).
	 */
	async #sessionUsage(session: Session): Promise<{ usage: RunUsage; inclSubagents: boolean } | undefined> {
		const pid = session.child.pid;
		try {
			const status = await this.#deps.automation(pid, { op: "status" });
			const value = status.ok && isRecord(status.value) ? status.value : undefined;
			const stats = value && isRecord(value.observation) ? value.observation.stats : undefined;
			if (!isRecord(stats)) return undefined;
			if (isRecord(stats.subagentTree)) return sessionTreeUsage(stats);
			const listed = await this.#deps.automation(pid, { op: "subagents" });
			const rows = await fillSubagentUsage(listed.ok ? readSubagentRows(listed.value) : []);
			const events = rows.length > 0 ? ((await this.#deps.readEvents?.(session.botId)) ?? []) : [];
			return sessionTreeUsage(stats, rows, blockingSubagents(events, rows));
		} catch {
			return undefined;
		}
	}

	/** After `agent_end`: record the run's usage against its baseline, then settle it through `get_state`. */
	async #endUsage(session: Session, run: Run): Promise<void> {
		const current = await this.#sessionUsage(session);
		// Without a baseline (adopted child) the run's share is unknown: record none.
		if (current && session.statsBaseline)
			run.usage = {
				run: usageDelta(current.usage, session.statsBaseline),
				session: current.usage,
				inclSubagents: current.inclSubagents,
			};
		if (session.run === run && !session.closed) this.#requestState(session);
	}

	#requestState(session: Session): void {
		session.stateRequest = `state-${++this.#seq}`;
		send(session, { id: session.stateRequest, type: "get_state" });
	}

	async #onFrame(session: Session, frame: Frame): Promise<void> {
		const run = session.run;
		if (frame.type === "response") {
			if (frame.id !== undefined && frame.id === session.stateRequest) {
				session.stateRequest = undefined;
				const data = frame.data;
				const sessionFile = isRecord(data) && typeof data.sessionFile === "string" ? data.sessionFile : undefined;
				if (run?.ended)
					await this.#finish(
						session,
						run,
						run.open ? { status: "incomplete", open: run.open } : { status: "completed" },
						sessionFile,
					);
			}
			return;
		}
		if (frame.type === "agent_end" && frame.willContinue !== true) {
			if (!run || run.ended || run.judging) return;
			const summary = lastAssistantText(frame.messages);
			if (summary) run.summary = summary;
			// Off the frame loop: the steer's own confirmation arrives as a frame.
			run.judging = true;
			void this.#judgeEnd(session, run);
			return;
		}
		if (frame.type === "extension_ui_request" && typeof frame.id === "string") {
			if (frame.method === "confirm") {
				// The endpoint confirming the supervisor's own queue_prompt: approved by the wake itself.
				if ((session.delivering || session.steering > 0) && frame.title === QUEUE_PROMPT_CONFIRM_TITLE)
					send(session, { type: "extension_ui_response", id: frame.id, confirmed: true });
				else await this.#confirm(session, frame.id, frame);
			} else if (typeof frame.method === "string" && UI_METHODS_NEEDING_REPLY[frame.method]) {
				const auto = (await this.#isFull(session.botId)) ? autoAnswer(frame) : undefined;
				if (auto) {
					send(session, { type: "extension_ui_response", id: frame.id, ...auto.response });
					await this.#journalAuto(session.botId, frame, auto.answer);
				} else send(session, { type: "extension_ui_response", id: frame.id, cancelled: true });
			}
		}
	}

	async #isFull(botId: BotId): Promise<boolean> {
		const bot = await this.#deps.bots.get(botId);
		return !!bot && botAutonomy(bot) === "full";
	}

	/** An approval a fully autonomous bot answered itself, journaled like an inbox decision. */
	async #journalAuto(botId: BotId, frame: Frame, answer: unknown): Promise<void> {
		await this.#deps.journal(botId, "approval_end", {
			kind: frame.method,
			title: typeof frame.title === "string" ? frame.title : undefined,
			status: "approved",
			by: AUTO_REVIEW,
			decidedBy: AUTO_REVIEW,
			auto: true,
			answer,
		});
	}

	async #confirm(session: Session, uiId: string, frame: Frame): Promise<void> {
		if (await this.#isFull(session.botId)) {
			send(session, { type: "extension_ui_response", id: uiId, confirmed: true });
			await this.#journalAuto(session.botId, frame, true);
			return;
		}
		const title = typeof frame.title === "string" ? frame.title : "Confirm";
		const message = typeof frame.message === "string" ? frame.message : "";
		const ttlMs =
			typeof frame.timeout === "number" && frame.timeout > 0
				? frame.timeout
				: (this.#deps.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS);
		await this.#updateBot(session.botId, { state: "waiting_approval" });
		let confirmed = false;
		try {
			const item = await this.#deps.inbox.openInboxItem(session.botId, {
				kind: "confirm",
				title,
				effect: message.slice(0, MAX_EFFECT_CHARS),
				ttlMs,
			});
			confirmed = (await this.#deps.inbox.awaitDecision(item.id, session.ui.signal)).approved;
		} catch {
			// Aborted (child gone) or the inbox refused: deny.
		}
		if (session.closed) return;
		send(session, { type: "extension_ui_response", id: uiId, confirmed });
		await this.#updateBot(session.botId, { state: "running" });
	}

	async #finish(
		session: Session,
		run: Run,
		outcome: RunOutcome,
		sessionFile?: string,
		retryAt?: number,
	): Promise<void> {
		if (session.run !== run) return;
		session.run = undefined;
		if (outcome.status === "completed" || outcome.status === "incomplete") this.#deps.wakes.markDelivered(run.wakeId);
		else if (outcome.status === "retry") this.#deps.wakes.markFailed(run.wakeId, outcome.error, false, retryAt);
		else this.#deps.wakes.markFailed(run.wakeId, outcome.error, true);
		const cwd = (await this.#deps.bots.get(session.botId))?.cwd;
		const endHead = cwd ? await this.#deps.headSha?.(cwd).catch(() => undefined) : undefined;
		await this.#deps.journal(session.botId, "run_end", {
			wakeId: run.wakeId,
			requestId: run.requestId,
			status: outcome.status,
			...(outcome.error ? { error: outcome.error } : {}),
			...(outcome.open ? { open: outcome.open } : {}),
			...(retryAt !== undefined ? { retryAt } : {}),
			...(run.usage
				? {
						usage: run.usage.run,
						sessionUsage: run.usage.session,
						...(run.usage.inclSubagents ? { inclSubagents: true } : {}),
					}
				: {}),
			...(run.summary ? { summary: run.summary } : {}),
			...(endHead ? { head: endHead } : {}),
		});
		const bot = await this.#updateBot(session.botId, {
			state: "idle",
			...(sessionFile ? { sessionFile } : {}),
			...(run.summary ? { lastSummary: clipSummary(run.summary) } : {}),
		});
		if (sessionFile) await this.#deps.journal(session.botId, "session_file", { sessionFile, wakeId: run.wakeId });
		// A takeover owns the session now: hand the file over by closing the child.
		if (bot?.state === "paused") this.#close(session);
		else this.#armIdle(session);
		run.result.resolve(outcome);
		void this.#schedule(0);
	}

	async #onExit(session: Session, exitCode?: number, signal?: number): Promise<void> {
		if (session.detached) return;
		session.closed = true;
		session.ui.abort();
		if (session.idleTimer !== undefined) this.#deps.clearTimer(session.idleTimer);
		if (this.#sessions.get(session.botId) === session) {
			this.#sessions.delete(session.botId);
			await this.#deps.hosts?.clear(session.botId);
		}
		this.#deps.onChange?.();
		const run = session.run;
		if (!run) return;
		session.run = undefined;
		await this.#interrupt(
			session.botId,
			run,
			`child exited (code ${exitCode ?? "?"}, signal ${signal ?? "-"})`,
			false,
		);
		run.result.resolve({ status: "interrupted", error: "child exited mid-run" });
		void this.#schedule(0);
	}

	/** `uncertain`: the supervisor did not see the child die, so whether the run had effects is unknown. */
	async #interrupt(
		botId: BotId,
		run: Pick<Run, "wakeId" | "requestId">,
		reason: string,
		uncertain = true,
	): Promise<void> {
		this.#deps.wakes.markFailed(run.wakeId, `interrupted: ${reason}`, true);
		await this.#deps.journal(botId, "interrupted", {
			wakeId: run.wakeId,
			requestId: run.requestId,
			reason,
			...(uncertain ? { uncertain: true } : {}),
		});
		await this.#updateBot(botId, { state: "failed" });
	}

	#armIdle(session: Session): void {
		if (session.idleTimer !== undefined) this.#deps.clearTimer(session.idleTimer);
		session.idleTimer = this.#deps.setTimer(() => {
			session.idleTimer = undefined;
			if (!session.run) this.#close(session);
		}, this.#deps.idleMs ?? DEFAULT_IDLE_MS);
	}

	/** End-of-input: the graceful stop of an RPC child. */
	#close(session: Session): void {
		session.child.closeInput();
	}

	/** Drop a superseded child: its exit no longer touches the bot's live session. */
	#detach(session: Session): void {
		if (session.idleTimer !== undefined) this.#deps.clearTimer(session.idleTimer);
		session.idleTimer = undefined;
		session.detached = true;
		session.ui.abort();
		this.#close(session);
	}

	/** Patch the bot; a takeover's `paused` is never overwritten by unattended bookkeeping. */
	async #updateBot(botId: BotId, patch: BotPatch): Promise<BotRecord | undefined> {
		for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
			const bot = await this.#deps.bots.get(botId);
			if (!bot) return undefined;
			const next = bot.state === "paused" ? { ...patch, state: undefined } : patch;
			if (next.state === undefined) delete next.state;
			if (Object.keys(next).length === 0) return bot;
			try {
				return await this.#deps.bots.update(botId, next, bot.revision);
			} catch (error) {
				if (!isRevisionConflict(error) || attempt === UPDATE_ATTEMPTS - 1) throw error;
			}
		}
		return undefined;
	}

	pids(): number[] {
		return [...this.#sessions.values()].map(s => s.child.pid);
	}

	busy(): boolean {
		return this.#activeRuns() > 0;
	}

	snapshot(): SupervisorSnapshot {
		return {
			sessions: [...this.#sessions.values()].map(s => ({
				botId: s.botId,
				child: s.child.state(),
				...(s.run ? { run: { wakeId: s.run.wakeId, requestId: s.run.requestId } } : {}),
			})),
		};
	}

	/** Hand the children to a successor host (re-exec): stop reading them, keep them running. */
	/**
	 * Let go of the children without stopping them, for a successor host that adopts them from the
	 * returned snapshot. The host keeps their output unread (the daemon pauses module children).
	 */
	detach(): SupervisorSnapshot {
		const snapshot = this.snapshot();
		this.#halt();
		for (const session of this.#sessions.values()) {
			session.closed = true;
			session.detached = true;
			session.ui.abort();
		}
		this.#sessions.clear();
		return snapshot;
	}

	/** Stop the loop and close every child; runs still in flight end as interrupted. */
	async stop(_reason: string): Promise<void> {
		this.#halt();
		const sessions = [...this.#sessions.values()];
		for (const session of sessions) {
			if (session.run) session.child.kill();
			else this.#close(session);
		}
		await Promise.all(sessions.map(s => s.child.exited));
	}

	#halt(): void {
		void this.#stopServices?.();
		this.#stopServices = undefined;
		this.#stopped = true;
		if (this.#timer !== undefined) this.#deps.clearTimer(this.#timer);
		this.#timer = undefined;
		for (const session of this.#sessions.values()) {
			if (session.idleTimer !== undefined) this.#deps.clearTimer(session.idleTimer);
			session.idleTimer = undefined;
		}
	}
}

interface Frame {
	type: string;
	id?: string;
	[key: string]: unknown;
}

function isFrame(value: unknown): value is Frame {
	return isRecord(value) && typeof value.type === "string" && (value.id === undefined || typeof value.id === "string");
}

/**
 * Full-autonomy answer to a `select` or `ask`: the recommended option (focused index, or one labelled
 * recommended), else the first. Other methods (free text, forms) have no standard answer: none.
 */
function autoAnswer(frame: Frame): { response: Record<string, unknown>; answer: unknown } | undefined {
	if (frame.method === "select" && Array.isArray(frame.options) && frame.options.length > 0) {
		const options = frame.options.map(String);
		const value = options[pickIndex(options, frame.initialIndex)];
		return { response: { value }, answer: value };
	}
	if (frame.method === "ask" && Array.isArray(frame.questions)) {
		const answers: Array<{ id: string; selectedOptions: string[] }> = [];
		for (const q of frame.questions) {
			if (!isRecord(q) || typeof q.id !== "string" || !Array.isArray(q.options) || q.options.length === 0)
				return undefined;
			const labels = q.options.map(o => (isRecord(o) ? String(o.label) : String(o)));
			answers.push({ id: q.id, selectedOptions: [labels[pickIndex(labels, q.recommended)]] });
		}
		return answers.length > 0 ? { response: { answers }, answer: answers } : undefined;
	}
	return undefined;
}

function pickIndex(options: string[], recommended: unknown): number {
	if (
		typeof recommended === "number" &&
		Number.isInteger(recommended) &&
		recommended >= 0 &&
		recommended < options.length
	)
		return recommended;
	const labelled = options.findIndex(o => /recommended/i.test(o));
	return labelled >= 0 ? labelled : 0;
}

const SUMMARY_CHARS = 500;

/** The last assistant message's text in an `agent_end` frame, on one bounded line. */
function lastAssistantText(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!isRecord(m) || m.role !== "assistant") continue;
		const parts = Array.isArray(m.content) ? m.content : [m.content];
		const text = parts
			.map(p => (typeof p === "string" ? p : isRecord(p) && p.type === "text" ? String(p.text ?? "") : ""))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		if (text) return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text;
	}
	return undefined;
}

function isRevisionConflict(error: unknown): boolean {
	return error instanceof RevisionConflict || (error instanceof Error && error.message === "RevisionConflict");
}

function newRun(wakeId: string, requestId: string): Run {
	return { wakeId, requestId, ended: false, continuations: 0, result: Promise.withResolvers<RunOutcome>() };
}

function send(session: Session, message: Record<string, unknown>): void {
	session.child.write(`${JSON.stringify(message)}\n`);
}

/** Store access for takeover/handback; defaults to the real bot store and journal. */
export interface TakeoverStore {
	get(id: BotId): BotRecord | undefined | Promise<BotRecord | undefined>;
	update(id: BotId, patch: BotPatch, expectedRevision: number): BotRecord | Promise<BotRecord>;
	journal(botId: BotId, type: BotEventType, data: Record<string, unknown>): void | Promise<void>;
}

function defaultTakeoverStore(): TakeoverStore {
	const store = openBotStore();
	return { get: id => store.get(id), update: (id, p, r) => store.update(id, p, r), journal: appendBotEvent };
}

async function setPaused(store: TakeoverStore, idOrName: string, paused: boolean): Promise<BotRecord> {
	for (let attempt = 0; ; attempt++) {
		const bot = await store.get(idOrName);
		if (!bot) throw new Error(`Unknown bot: ${idOrName}`);
		try {
			return await store.update(
				bot.id,
				paused ? { state: "paused" } : { state: "idle", pausedReason: undefined },
				bot.revision,
			);
		} catch (error) {
			if (!isRevisionConflict(error) || attempt === UPDATE_ATTEMPTS - 1) throw error;
		}
	}
}

/**
 * Take over a bot (D9): pause unattended work and return the session to open with `omp --resume`.
 * A run in flight finishes; the supervisor then closes the child instead of idling it.
 */
export async function requestTakeover(
	idOrName: string,
	store: TakeoverStore = defaultTakeoverStore(),
): Promise<{ sessionFile?: string; cwd: string }> {
	const bot = await setPaused(store, idOrName, true);
	await store.journal(bot.id, "takeover", { sessionFile: bot.sessionFile });
	return { sessionFile: bot.sessionFile, cwd: bot.cwd };
}

/** Hand a taken-over bot back: unattended wakes resume on the supervisor's next tick. */
export async function handback(idOrName: string, store: TakeoverStore = defaultTakeoverStore()): Promise<BotRecord> {
	const bot = await setPaused(store, idOrName, false);
	await store.journal(bot.id, "handback", {});
	return bot;
}

/** Side services the supervisor hosts while it runs. */
export interface ServiceHooks {
	adapterEnabled(): Promise<boolean>;
	startAdapter(): Promise<{ stop(force?: boolean): unknown }>;
	startTriggers(): () => void;
}

/** Start file/git triggers, and the HTTP adapter only when its config enables it. Returns their stop. */
export async function startSupervisorServices(hooks: ServiceHooks): Promise<() => Promise<void>> {
	const stopTriggers = hooks.startTriggers();
	const adapter = (await hooks.adapterEnabled()) ? await hooks.startAdapter() : undefined;
	return async () => {
		stopTriggers();
		await adapter?.stop(true);
	};
}

/** Real dependencies over the bot store, wake queue, routines, inbox, budget admission and surfaces. */
export function defaultSupervisorDeps(
	host: Pick<SupervisorDeps, "spawn" | "adoptChild" | "onChange"> & Partial<SupervisorDeps>,
): SupervisorDeps {
	const store = openBotStore();
	const root = store.root;
	const wakes = openWakeQueue({
		root,
		journal: (id, type, data) => void appendBotEvent(id, type as BotEventType, data),
	});
	const routines = () => openRoutineStore({ root, queue: wakes });
	return {
		now: Date.now,
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: handle => clearTimeout(handle as NodeJS.Timeout),
		sleep: ms => Bun.sleep(ms),
		command: ompCommand(),
		env: childEnv(),
		bots: { get: id => store.get(id), update: (id, p, r) => store.update(id, p, r) },
		journal: appendBotEvent,
		memory: botId => memoryContext(botId, { root }),
		readEvents: botId => readBotEvents(botId, { root, limit: 2000 }),
		async frugalConfig(bot) {
			const envelope = bot.workflowId ? await readEnvelope(bot.workflowId) : undefined;
			const policy = envelope?.state === "known" ? envelopePolicy(envelope.envelope) : botPolicy(bot);
			const settings = await Settings.current?.catch(() => undefined);
			const text = frugalConfigText(bundledModels(), {
				policy,
				prefer: settings?.getModelRole("default")?.split("/")[0],
				explicitRoles: settings !== undefined && Object.keys(cfgModelRoles.get(settings)).length > 0,
			});
			if (!text) return undefined;
			const file = path.join(os.tmpdir(), `omp-frugal-${bot.id}.yml`);
			await Bun.write(file, text);
			return file;
		},
		headSha: async cwd => (await vcs.git(cwd)?.headSha()) ?? undefined,
		automation: (pid, request) => requestAutomation(request, { pid }),
		hosts: { set: (botId, host) => writeBotHost(botId, host, root), clear: botId => clearBotHost(botId, root) },
		wakes,
		inbox: {
			openInboxItem: (botId, input) => openInboxItem(botId, input),
			awaitDecision: (id, signal) => awaitDecision(id, signal),
		},
		budget: {
			async refusal(bot) {
				if (!bot.workflowId) return undefined;
				const result = await evaluateAdmission({ workflowId: bot.workflowId });
				return result.ok ? undefined : result.reason;
			},
			async pause(botId, reason) {
				await pauseForBudget(botId, { reason });
			},
		},
		async beforeTick(now) {
			// Bots from before the per-bot cap get their $10 envelope.
			await migrateBotEnvelopes(store, botBudgetsDir(root));
			routines().fireRoutines(now);
			for (const bot of await store.list()) enqueueGoalResume(root, wakes, bot.id, now);
			await expireDue();
		},
		startServices: () =>
			startSupervisorServices({
				adapterEnabled: async () => (await readAdapterConfig(root)).enabled,
				startAdapter: () => {
					const surface = defaultSurfaceDeps(root);
					const collab = defaultCollabDeps(root);
					return startHttpAdapter({
						botsRoot: root,
						getBot: id => store.get(id),
						listBots: () => store.list(),
						status: async botId => (await statusRows(surface)).find(row => row.id === botId),
						enqueueWake: (botId, input) => collab.enqueueWake(botId, input),
						pending: botId => pending(botId),
						decide: (id, approve, by) => decide(id, approve, by),
						fireWebhook: (botId, name, payload, requestId) =>
							fireWebhook({ routines: routines() }, botId, name, { payload, requestId }),
						now: Date.now,
					});
				},
				startTriggers: () => startTriggers({ routines: routines() }, () => {}),
			}),
		...host,
	};
}

/** The running omp: a compiled binary runs itself; a source checkout runs its CLI entry under bun. */
export function ompCommand(): { application: string; args: string[] } {
	const entry = process.argv[1];
	const compiled = !entry || entry.startsWith("/$bunfs/") || entry === process.execPath;
	return compiled ? { application: process.execPath, args: [] } : { application: process.execPath, args: [entry] };
}

function childEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	return env;
}

export interface SupervisorStatus {
	pid: number;
	mode: "daemon" | "serve";
	startedAt: number;
	heartbeatAt: number;
	children: number[];
}

/** `<bots root>/supervisor.json`: the live supervisor's heartbeat, read by `omp automation supervisor-status`. */
export function supervisorStatusFile(root: string = botsRoot()): string {
	return path.join(root, "supervisor.json");
}

export class SupervisorRunning extends Error {}

/**
 * Run the one per-user supervisor in this process: take the user lock, start the loop with the
 * real dependencies and keep its status file fresh. `release` stops the heartbeat and frees the lock.
 */
export async function hostSupervisor(opts: {
	mode: SupervisorStatus["mode"];
	host: Pick<SupervisorDeps, "spawn" | "adoptChild" | "onChange">;
	restore?: SupervisorSnapshot;
}): Promise<{ supervisor: Supervisor; restored: RunHandle[]; release(): void }> {
	const root = botsRoot();
	await ensurePrivateDir(root);
	const lock = tryAcquireFileLock(path.join(root, "supervisor"));
	if (!lock) throw new SupervisorRunning("A bot supervisor is already running for this user.");
	const deps = defaultSupervisorDeps(opts.host);
	const startedAt = Date.now();
	const statusFile = supervisorStatusFile(root);
	const writeStatus = () =>
		writeJsonAtomic(statusFile, {
			pid: process.pid,
			mode: opts.mode,
			startedAt,
			heartbeatAt: Date.now(),
			children: supervisor.pids(),
		} satisfies SupervisorStatus);
	const beforeTick = deps.beforeTick;
	deps.beforeTick = async now => {
		await writeStatus();
		await beforeTick?.(now);
	};
	const supervisor = new Supervisor(deps, opts.restore);
	let restored: RunHandle[];
	try {
		restored = await supervisor.start();
	} catch (error) {
		lock.release();
		throw error;
	}
	await writeStatus();
	return {
		supervisor,
		restored,
		release() {
			lock.release();
			void fs.rm(statusFile, { force: true });
		},
	};
}

/** The live supervisor's status, or undefined when none runs. */
export async function readSupervisorStatus(root: string = botsRoot()): Promise<SupervisorStatus | undefined> {
	const status = await readJson<SupervisorStatus>(supervisorStatusFile(root));
	if (!status || typeof status.pid !== "number") return undefined;
	try {
		process.kill(status.pid, 0);
	} catch {
		return undefined;
	}
	return status;
}
