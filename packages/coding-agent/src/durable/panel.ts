/**
 * Data for the TUI "Durable bots" panel: one row per bot (state, current run, usage, budget, todos,
 * subagents, next wake, activity) and a per-bot detail (journal, todos, subagents, run history,
 * last result, pending approvals). Read from the bot store, status rows, the bot-tagged journal and,
 * for a bot with a live host, its automation endpoint (`status`, `todos`, `subagents`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type AutomationRequest, type AutomationResult, requestAutomation } from "../automation/local-endpoint";
import { defaultSurfaceDeps } from "./cli/surfaces";
import { type BotHost, botHost } from "./hosts";
import { pending } from "./inbox";
import { botsRoot } from "./store";
import { type StatusRow, statusRows, type SurfaceDeps } from "./surfaces";
import type { BotEvent, BotId, BotState, InboxItem } from "./types";
import {
	type BotUsageTotals,
	botUsageTotals,
	type RunHistoryEntry,
	type RunUsage,
	readUsage,
	runHistory,
	usageDelta,
	usageFromStats,
} from "./usage";

/** Journal events scanned per bot for totals, the current run and activity. */
export const PANEL_EVENT_SCAN = 2000;
const ACTIVITY_CHARS = 200;

export interface BotPanelDeps extends SurfaceDeps {
	/** Bots root; the panel costs one failed `readdir` while it does not exist. */
	root: string;
	host(botId: BotId): Promise<BotHost | undefined>;
	automation(pid: number, request: AutomationRequest): Promise<AutomationResult<unknown>>;
	pendingApprovals(botId: BotId): Promise<InboxItem[]>;
	now(): number;
	/** A task file's text; undefined when unreadable. */
	readTaskFile(file: string): Promise<string | undefined>;
	/** Commits on the workspace's branch after `base` (its HEAD at run start); undefined when unknown. */
	commitsSince(cwd: string, base: string): Promise<number | undefined>;
}

export interface BotPanelRow {
	id: BotId;
	name: string;
	state: BotState;
	/** Why it is paused (budget stop). */
	pausedReason?: string;
	/** Start of the run in flight. */
	runStartedAt?: number;
	/** Tokens and cost of the run in flight (live host stats minus the session's last recorded total). */
	runUsage?: RunUsage;
	totals: BotUsageTotals;
	/** USD envelope: cumulative journaled cost against its ceiling. */
	budget?: { workflowId: string; spent: number; ceiling: number; unit: string | null; status: string };
	todos?: { done: number; total: number };
	/** Ticked cards of the run's task file (`.omp/tasks/…`), when one is linked. */
	cards?: { done: number; total: number; file: string };
	/** Commits on the bot's branch since its last run started. */
	commits?: number;
	subagents?: number;
	nextWakeAt?: number;
	/** One line: current activity while running, else the last result. */
	activity?: string;
	pendingApprovals: number;
	/** Newest journal event time. */
	lastActivityAt?: number;
}

export interface BotSubagent {
	id: string;
	agent?: string;
	description?: string;
	status: string;
	tokens?: number;
	cost?: number;
}

export interface BotTodo {
	content: string;
	status: string;
}

export interface BotDetail {
	row: BotPanelRow;
	events: BotEvent[];
	todos: BotTodo[];
	subagents: BotSubagent[];
	runs: RunHistoryEntry[];
	lastResult?: string;
	approvals: InboxItem[];
}

function oneLine(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > ACTIVITY_CHARS ? `${line.slice(0, ACTIVITY_CHARS - 1)}…` : line;
}

async function ask(deps: BotPanelDeps, host: BotHost | undefined, request: AutomationRequest): Promise<unknown> {
	if (!host) return undefined;
	try {
		const result = await deps.automation(host.pid, request);
		return result.ok ? result.value : undefined;
	} catch {
		return undefined;
	}
}

/** Last `run_end` text: its error, else the session's final assistant text, else its status. */
function lastResultText(events: readonly BotEvent[]): string | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.type === "interrupted") return `interrupted: ${String(e.data.reason ?? "")}`;
		if (e.type !== "run_end") continue;
		if (typeof e.data.error === "string") return `${String(e.data.status)}: ${e.data.error}`;
		if (typeof e.data.summary === "string") return e.data.summary;
		return String(e.data.status ?? "completed");
	}
	return undefined;
}

function buildRow(
	status: StatusRow,
	events: readonly BotEvent[],
	observation: Record<string, unknown> | undefined,
	approvals: number,
	pausedReason: string | undefined,
): BotPanelRow {
	const totals = botUsageTotals(events);
	const row: BotPanelRow = {
		id: status.id,
		name: status.name,
		state: status.state,
		totals,
		pendingApprovals: approvals,
		...(pausedReason ? { pausedReason } : {}),
		...(status.nextWakeAt !== undefined ? { nextWakeAt: status.nextWakeAt } : {}),
		...(events.length > 0 ? { lastActivityAt: events[events.length - 1].ts } : {}),
	};
	if (status.budget && status.budget.unit !== "tokens")
		row.budget = {
			workflowId: status.budget.workflowId,
			spent: totals.cost,
			ceiling: status.budget.ceiling,
			unit: status.budget.unit,
			status: status.budget.status,
		};
	// The run in flight: a run_start after the last run_end/interrupted. The session's total at that
	// run_end is the baseline live stats are measured against.
	let sessionTotal: RunUsage | undefined;
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.type === "run_end" || e.type === "interrupted") {
			sessionTotal = readUsage(e.data.sessionUsage);
			break;
		}
		if (e.type === "run_start" && row.runStartedAt === undefined && status.state !== "idle") row.runStartedAt = e.ts;
	}
	if (observation) {
		const live = usageFromStats(observation.stats);
		if (live && row.runStartedAt !== undefined) row.runUsage = usageDelta(live, sessionTotal);
		const todos = observation.todos;
		if (isRecord(todos) && typeof todos.done === "number" && typeof todos.open === "number")
			row.todos = { done: todos.done, total: todos.done + todos.open };
		if (typeof observation.subagentsRunning === "number") row.subagents = observation.subagentsRunning;
		const tool = observation.activeTool;
		if (isRecord(tool) && typeof tool.name === "string") row.activity = oneLine(`▸ ${tool.name}`);
		else if (typeof observation.lastAssistant === "string" && observation.lastAssistant)
			row.activity = oneLine(observation.lastAssistant);
	}
	if (!row.activity) {
		const last = lastResultText(events);
		if (last) row.activity = oneLine(last);
	}
	return row;
}

/** Panel dependencies against the real store, journal, inbox, budget envelopes and bot hosts. */
export function defaultBotPanelDeps(root: string = botsRoot()): BotPanelDeps {
	return {
		...defaultSurfaceDeps(root),
		root,
		host: botId => botHost(botId, root),
		automation: (pid, request) => requestAutomation(request, { pid }),
		pendingApprovals: botId => pending(botId, { root }),
		now: Date.now,
		readTaskFile: file =>
			Bun.file(file)
				.text()
				.catch(() => undefined),
		async commitsSince(cwd, base) {
			try {
				return (await vcs.git(cwd)?.revListRange(base, "HEAD"))?.length;
			} catch {
				return undefined;
			}
		},
	};
}

/** Task card checkboxes: `- [x] …` (done) or `- [ ] …`. */
const CARD_RE = /^\s*[-*+]\s+\[([ xX])\]/gm;
/** A `.omp/tasks/…` path in a prompt or tool args. */
const TASK_FILE_RE = /[^\s"'`()<>]*\.omp\/tasks\/[^\s"'`()<>]+/;
/** Tools whose args name the file they write. */
const FILE_TOOLS: Record<string, true> = { write: true, edit: true, ast_edit: true };

/** Ticked and total cards in a task file's text; undefined when it has none. */
export function countCards(text: string): { done: number; total: number } | undefined {
	let done = 0;
	let total = 0;
	for (const match of text.matchAll(CARD_RE)) {
		total++;
		if (match[1] !== " ") done++;
	}
	return total > 0 ? { done, total } : undefined;
}

/**
 * The run's task file: the one its wake prompt names, else the newest `.omp/tasks` file the bot
 * wrote (from `tool_start` args).
 */
export function linkedTaskFile(prompt: string | undefined, events: readonly BotEvent[]): string | undefined {
	const named = prompt?.match(TASK_FILE_RE)?.[0];
	// Prose ends a path with punctuation: "…in .omp/tasks/cards.md, then…".
	if (named) return named.replace(/[.,;:!?]+$/, "");
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if ((e.type as string) !== "tool_start" || !FILE_TOOLS[String(e.data.name)]) continue;
		const args = isRecord(e.data.args) ? e.data.args.text : e.data.args;
		const found = typeof args === "string" ? args.match(TASK_FILE_RE)?.[0] : undefined;
		if (found) return found;
	}
	return undefined;
}

/** Cards and commits of the bot's last run; empty when it has no task file or start HEAD. */
async function runProgress(
	deps: BotPanelDeps,
	bot: { id: BotId; cwd: string } | undefined,
	events: readonly BotEvent[],
): Promise<Pick<BotPanelRow, "cards" | "commits">> {
	if (!bot) return {};
	let start: BotEvent | undefined;
	for (let i = events.length - 1; i >= 0 && !start; i--) if (events[i].type === "run_start") start = events[i];
	const wakeId = typeof start?.data.wakeId === "string" ? start.data.wakeId : undefined;
	const wake = wakeId ? (await deps.pendingWakes(bot.id)).find(w => w.id === wakeId) : undefined;
	const out: Pick<BotPanelRow, "cards" | "commits"> = {};
	const file = linkedTaskFile(wake?.prompt, events);
	if (file) {
		const text = await deps.readTaskFile(path.resolve(bot.cwd, file));
		const cards = text === undefined ? undefined : countCards(text);
		if (cards) out.cards = { ...cards, file };
	}
	if (typeof start?.data.head === "string") {
		const commits = await deps.commitsSince(bot.cwd, start.data.head);
		if (commits !== undefined) out.commits = commits;
	}
	return out;
}

/** Whether any bot exists, at the cost of one `readdir` (none while the root is missing). */
export async function anyBots(root: string): Promise<boolean> {
	try {
		return (await fs.readdir(root)).some(e => e.startsWith("bot-"));
	} catch {
		return false;
	}
}

async function observe(deps: BotPanelDeps, botId: BotId) {
	const host = await deps.host(botId);
	const status = await ask(deps, host, { op: "status" });
	const observation = isRecord(status) && isRecord(status.observation) ? status.observation : undefined;
	return { host, observation };
}

/** Every bot's panel row; `[]` without touching the store when no bot exists. */
export async function loadBotPanel(deps: BotPanelDeps): Promise<BotPanelRow[]> {
	if (!(await anyBots(deps.root))) return [];
	const [rows, bots] = await Promise.all([statusRows(deps), deps.listBots()]);
	const byId = new Map(bots.map(b => [b.id, b]));
	return Promise.all(
		rows.map(async status => {
			const [events, approvals, live] = await Promise.all([
				deps.readEvents(status.id, PANEL_EVENT_SCAN),
				deps.pendingApprovals(status.id),
				status.state === "idle" || status.state === "paused"
					? undefined
					: observe(deps, status.id).catch(() => undefined),
			]);
			const row = buildRow(status, events, live?.observation, approvals.length, byId.get(status.id)?.pausedReason);
			return Object.assign(row, await runProgress(deps, byId.get(status.id), events));
		}),
	);
}

/** One bot's drill-down; undefined when the bot is gone. */
export async function loadBotDetail(deps: BotPanelDeps, botId: BotId): Promise<BotDetail | undefined> {
	const status = (await statusRows(deps)).find(r => r.id === botId);
	if (!status) return undefined;
	const bot = (await deps.listBots()).find(b => b.id === botId);
	const [events, approvals, live] = await Promise.all([
		deps.readEvents(botId, PANEL_EVENT_SCAN),
		deps.pendingApprovals(botId),
		observe(deps, botId),
	]);
	const [todosValue, subagentsValue] = await Promise.all([
		ask(deps, live.host, { op: "todos" }),
		ask(deps, live.host, { op: "subagents" }),
	]);
	const todos: BotTodo[] = [];
	const phases = isRecord(todosValue) && Array.isArray(todosValue.phases) ? todosValue.phases : [];
	for (const phase of phases)
		if (isRecord(phase) && Array.isArray(phase.tasks))
			for (const task of phase.tasks)
				if (isRecord(task))
					todos.push({ content: oneLine(String(task.content ?? "")), status: String(task.status ?? "pending") });
	const subagents: BotSubagent[] = [];
	const listed = isRecord(subagentsValue) && Array.isArray(subagentsValue.subagents) ? subagentsValue.subagents : [];
	for (const s of listed)
		if (isRecord(s) && typeof s.id === "string")
			subagents.push({
				id: s.id,
				status: String(s.status ?? "unknown"),
				...(typeof s.agent === "string" ? { agent: s.agent } : {}),
				...(typeof s.description === "string" ? { description: oneLine(s.description) } : {}),
				...(typeof s.tokens === "number" ? { tokens: s.tokens } : {}),
				...(typeof s.cost === "number" ? { cost: s.cost } : {}),
			});
	const row = Object.assign(
		buildRow(status, events, live.observation, approvals.length, bot?.pausedReason),
		await runProgress(deps, bot, events),
	);
	return {
		row,
		events: events.slice(-50),
		todos,
		subagents,
		runs: [
			...(row.runStartedAt !== undefined
				? [
						{
							startedAt: row.runStartedAt,
							endedAt: deps.now(),
							status: "running",
							live: true,
							...(row.runUsage ? { usage: row.runUsage } : {}),
						},
					]
				: []),
			...runHistory(events),
		],
		lastResult: lastResultText(events),
		approvals,
	};
}
