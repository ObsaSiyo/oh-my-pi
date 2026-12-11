/**
 * Data for the TUI "Durable bots" panel: one row per bot (state, current run, usage, budget, todos,
 * subagents, next wake, activity) and a per-bot detail (journal, todos, subagents, run history,
 * last result, pending approvals). Read from the bot store, status rows, the bot-tagged journal and,
 * for a bot with a live host, its automation endpoint (`status`, `todos`, `subagents`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import { installedBuildStamp } from "../automation/build-stamp";
import { readLedger, readProjectLedger, readWorkspace } from "./panel-sources";
import { openRoutineStore } from "./routines";
import { openWakeQueue } from "./wakes";
import { botPolicy } from "./cap";
import { argsPreview, diagnose, openTool, runStartIndex, skillsRead, specsTouched } from "./diagnostics";
import { buildSubLines, type SubLine, type SubtreeFacts } from "./subtree";
import { type AutomationRequest, type AutomationResult, requestAutomation } from "../automation/local-endpoint";
import { defaultSurfaceDeps } from "./cli/surfaces";
import { type BotHost, botHost } from "./hosts";
import { pending } from "./inbox";
import { botsRoot } from "./store";
import { nextRoutineFire, type StatusRow, statusRows, type SurfaceDeps } from "./surfaces";
import type { BotEvent, BotId, BotPolicy, BotRecord, BotState, InboxItem } from "./types";
import { fillSubagentUsage } from "./subagent-usage";
import {
	activeSubagents,
	blockingSubagents,
	type BotUsageTotals,
	botUsageTotals,
	type RunHistoryEntry,
	type RunUsage,
	readUsage,
	readSubagentRows,
	runHistory,
	type SubagentUsageRow,
	sessionTreeUsage,
	usageDelta,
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
	/** Subagent rows with tokens and cost filled from their session files where the host gave none. */
	fillSubagentUsage(rows: readonly SubagentUsageRow[]): Promise<SubagentUsageRow[]>;
	/** A task file's text; undefined when unreadable. */
	readTaskFile(file: string): Promise<string | undefined>;
	/** Workspace state of `cwd` (branch, dirty files, ahead of upstream, last commit); cheap, cached by the caller. */
	workspace?(
		cwd: string,
	): Promise<{ branch?: string; dirty: number; ahead?: number; lastCommitAt?: number } | undefined>;
	/** The bot's cost ledger: its linked envelope, else its per-session cost log. */
	ledger?(
		bot: BotRecord,
	): Promise<{ reserved: number; settled: number; unknown: number; remaining?: number } | undefined>;
	/** The project ledger (task cards) named by the workspace. */
	projectLedger?(cwd: string): Promise<{ name: string; open: number; closed: number } | undefined>;
	/** Time-based routines of a bot with their next fire. */
	routines?(botId: BotId): Array<{ name: string; nextAt: number }> | Promise<Array<{ name: string; nextAt: number }>>;
	/** The installed build stamp, to spot a child running an older build. */
	installedBuild?(): string | undefined;
	/** Commits on the workspace's branch after `base` (its HEAD at run start); undefined when unknown. */
	commitsSince(cwd: string, base: string, end?: string): Promise<number | undefined>;
}

export interface BotPanelRow {
	id: BotId;
	name: string;
	state: BotState;
	/** Spending policy (B8). */
	policy?: BotPolicy;
	/** Why it is paused (budget stop). */
	pausedReason?: string;
	/** Start of the run in flight. */
	runStartedAt?: number;
	/** Tokens and cost of the run in flight: the session tree's live total minus its total at run start. */
	runUsage?: RunUsage;
	/** The live session tree's total when the run's start total is unknown (shown as `session`, not the run's). */
	sessionUsage?: RunUsage;
	/** `runUsage`/`sessionUsage` include subagents (the host's tree, or its `subagents` rows). */
	inclSubagents?: boolean;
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
	/** Sub-lines under the row, in section order (unfolded). */
	lines?: SubLine[];
	/**
	 * One line. During a run, only that run: its active tool with an args preview, else its latest
	 * tool or message, else `starting…`. Otherwise the last run, labelled `last run: …`.
	 */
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

/** Characters of a tool's args the activity line previews. */
const ARGS_PREVIEW_CHARS = 60;

function textField(value: unknown): string | undefined {
	const text = isRecord(value) ? value.text : value;
	return typeof text === "string" && text.trim() ? text : undefined;
}

function toolLine(name: string, args: unknown): string {
	const preview = textField(args)?.replace(/\s+/g, " ").trim();
	const cut =
		preview && preview.length > ARGS_PREVIEW_CHARS ? `${preview.slice(0, ARGS_PREVIEW_CHARS - 1)}…` : preview;
	return oneLine(`▸ ${name}${cut ? ` ${cut}` : ""}`);
}

/**
 * The run in flight's activity: the host's active tool, else the newest `tool_start` or `message`
 * journaled since `runStart` (index of its `run_start`), else `starting…`.
 */
function currentActivity(
	events: readonly BotEvent[],
	runStart: number,
	observation: Record<string, unknown> | undefined,
): string {
	const tool = observation?.activeTool;
	if (isRecord(tool) && typeof tool.name === "string") return toolLine(tool.name, tool.args);
	for (let i = events.length - 1; i > runStart; i--) {
		const e = events[i];
		const type = e.type as string;
		if (type === "tool_start" && typeof e.data.name === "string") return toolLine(e.data.name, e.data.args);
		if (type === "message") {
			const text = textField(e.data.text);
			if (text) return oneLine(text);
		}
	}
	return "starting…";
}

/** `last run: completed 3m ago · $0.42`, or a failed/interrupted run with its reason. */
function lastRunLine(events: readonly BotEvent[], now: number): string | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.type !== "run_end" && e.type !== "interrupted") continue;
		const status = e.type === "interrupted" ? "interrupted" : String(e.data.status ?? "completed");
		const reason =
			typeof e.data.error === "string"
				? e.data.error
				: typeof e.data.reason === "string"
					? e.data.reason
					: undefined;
		const ago = now - e.ts < 1000 ? "just now" : `${formatDuration(now - e.ts)} ago`;
		const cost = readUsage(e.data.usage)?.cost;
		return oneLine(
			`last run: ${status} ${ago}${cost !== undefined ? ` · $${cost.toFixed(2)}` : ""}${reason ? `: ${reason}` : ""}`,
		);
	}
	return undefined;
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

/** What a live host reported: `status.observation` and, when fetched, its `subagents` rows. */
interface LiveHost {
	observation?: Record<string, unknown>;
	subagents?: SubagentUsageRow[];
	todos?: Array<{ content: string; status: string }>;
	jobs?: Array<{ label: string; status: string; startedAt: number }>;
	clients?: Array<{ command: string; pid?: number; since?: number }>;
	/** A host was expected but its status did not answer. */
	down?: boolean;
}

/**
 * The session tree's total when the current run started: its `run_baseline` (or a `run_start` that
 * carries one), else the previous `run_end`'s session total; undefined when none is recorded.
 */
export function runBaseline(events: readonly BotEvent[]): RunUsage | undefined {
	let i = events.length - 1;
	let baseline: RunUsage | undefined;
	for (; i >= 0; i--) {
		const e = events[i];
		if (e.type === "run_baseline") baseline ??= readUsage(e.data.sessionUsage);
		if (e.type === "run_start") {
			baseline ??= readUsage(e.data.sessionUsage);
			break;
		}
	}
	if (baseline) return baseline;
	for (i--; i >= 0; i--) {
		const e = events[i];
		if (e.type === "run_end" || e.type === "interrupted") return readUsage(e.data.sessionUsage);
		if (e.type === "run_start") return undefined;
	}
	return undefined;
}

function buildRow(
	status: StatusRow,
	events: readonly BotEvent[],
	live: LiveHost | undefined,
	approvals: number,
	pausedReason: string | undefined,
	now: number,
	policy?: BotPolicy,
): BotPanelRow {
	const observation = live?.observation;
	const totals = botUsageTotals(events);
	const row: BotPanelRow = {
		id: status.id,
		name: status.name,
		state: status.state,
		totals,
		pendingApprovals: approvals,
		...(policy ? { policy } : {}),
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
	// The run in flight: a run_start after the last run_end/interrupted.
	let runStart = -1;
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.type === "run_end" || e.type === "interrupted") break;
		if (e.type === "run_start" && status.state !== "idle") {
			row.runStartedAt = e.ts;
			runStart = i;
			break;
		}
	}
	if (observation) {
		const rows = live?.subagents ?? [];
		const tree = sessionTreeUsage(observation.stats, rows, blockingSubagents(events, rows));
		if (tree) {
			const baseline = row.runStartedAt !== undefined ? runBaseline(events) : undefined;
			if (baseline) row.runUsage = usageDelta(tree.usage, baseline);
			else row.sessionUsage = tree.usage;
			if (tree.inclSubagents) row.inclSubagents = true;
		}
		const todos = observation.todos;
		if (isRecord(todos) && typeof todos.done === "number" && typeof todos.open === "number")
			row.todos = { done: todos.done, total: todos.done + todos.open };
		const active = live?.subagents ? activeSubagents(live.subagents) : observation.subagentsRunning;
		if (typeof active === "number" && active > 0) row.subagents = active;
	}
	// Never a previous run's outcome while one is in progress.
	const activity =
		row.runStartedAt !== undefined || status.state === "running"
			? currentActivity(events, runStart, observation)
			: lastRunLine(events, now);
	if (activity) row.activity = activity;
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
		fillSubagentUsage,
		workspace: readWorkspace,
		ledger: readLedger,
		projectLedger: readProjectLedger,
		installedBuild: installedBuildStamp,
		routines: botId => {
			const queue = openWakeQueue({ root });
			const now = Date.now();
			return openRoutineStore({ root, queue })
				.listRoutines(botId)
				.flatMap(r => {
					const at = nextRoutineFire([r], queue.list(botId), now);
					return at === undefined ? [] : [{ name: r.name, nextAt: at }];
				});
		},
		readTaskFile: file =>
			Bun.file(file)
				.text()
				.catch(() => undefined),
		async commitsSince(cwd, base, end) {
			try {
				return (await vcs.git(cwd)?.revListRange(base, end ?? "HEAD"))?.length;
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

const SPEC_STATUS_RE = /\*\*Status:\*\*\s*(.+)/;

/** Status line of a spec's text (`**Status:** draft`), first words. */
export function specStatus(text: string): string | undefined {
	return text.match(SPEC_STATUS_RE)?.[1]?.replace(/\s+/g, " ").trim().slice(0, 40);
}

async function specFacts(
	deps: BotPanelDeps,
	bot: BotRecord,
	events: readonly BotEvent[],
	runStart: number,
	row: BotPanelRow,
): Promise<SubtreeFacts["specs"]> {
	const paths = [...(bot.specs ?? []), ...specsTouched(events, runStart)];
	const out: SubtreeFacts["specs"] = [];
	for (const spec of [...new Set(paths)].slice(0, 4)) {
		const name = path.basename(spec).replace(/\.md$/, "");
		const text = await deps.readTaskFile(path.resolve(bot.cwd, spec));
		const card = await deps.readTaskFile(path.resolve(bot.cwd, ".omp/tasks", `${name}.md`));
		const cards = (card === undefined ? undefined : countCards(card)) ?? row.cards;
		const status = text === undefined ? undefined : specStatus(text);
		out.push({
			name,
			...(status ? { status } : {}),
			...(cards ? { cards: { done: cards.done, total: cards.total } } : {}),
		});
	}
	return out;
}

/** The sub-lines of a bot row from everything the panel can read (see {@link buildSubLines}). */
async function rowLines(
	deps: BotPanelDeps,
	bot: BotRecord | undefined,
	status: StatusRow,
	events: readonly BotEvent[],
	live: LiveHost | undefined,
	row: BotPanelRow,
): Promise<SubLine[]> {
	if (!bot) return [];
	const now = deps.now();
	const running = row.runStartedAt !== undefined || status.state === "running";
	const start = runStartIndex(events);
	const obs = live?.observation;
	const open = running ? openTool(events, start, now) : undefined;
	let message: string | undefined;
	for (let i = events.length - 1; i > start && message === undefined; i--) {
		if ((events[i].type as string) === "message") message = textField(events[i].data.text);
	}
	const todos = live?.todos ?? [];
	const done = row.todos?.done ?? todos.filter(t => t.status === "completed").length;
	const total = row.todos?.total ?? todos.length;
	const lag = (!!row.cards && done < row.cards.done) || ((row.commits ?? 0) > 0 && done === 0 && total > 0);
	const pendingWakes = (await deps.pendingWakes(bot.id))
		.filter(w => w.status === "pending")
		.toSorted((a, b) => a.dueAt - b.dueAt);
	const [spec, ledger, project, routines, workspace] = await Promise.all([
		specFacts(deps, bot, events, start, row),
		deps.ledger?.(bot),
		deps.projectLedger?.(bot.cwd),
		deps.routines?.(bot.id),
		deps.workspace?.(bot.cwd),
	]);
	const ctx =
		obs && isRecord(obs.context) && typeof obs.context.percent === "number" ? obs.context.percent : undefined;
	let handoffs = 0;
	for (let i = events.length - 1; i > start; i--) if (events[i].type === "handoff_in") handoffs++;
	const warnings = diagnose({
		events,
		now,
		state: status.state,
		pausedReason: bot.pausedReason,
		running,
		requiredSkills: bot.skills ?? [],
		childBuild: typeof obs?.build === "string" ? obs.build : undefined,
		installedBuild: deps.installedBuild?.(),
		endpointDown: live?.down === true,
	});
	return buildSubLines({
		now,
		running,
		...(open
			? { tool: { name: open.name, args: open.args, elapsedMs: open.elapsedMs } }
			: running && isRecord(obs?.activeTool) && typeof obs.activeTool.name === "string"
				? { tool: { name: obs.activeTool.name, args: argsPreview(textField(obs.activeTool.args) ?? "") } }
				: {}),
		...(message ? { message } : {}),
		warnings,
		...(total > 0 ? { todos: { items: todos, done, total, lag } } : {}),
		specs: spec,
		...(ledger ? { ledger } : {}),
		...(project ? { project } : {}),
		subagents: (live?.subagents ?? []).map(a => ({
			id: a.id,
			status: a.status,
			...(a.parentId ? { parentId: a.parentId } : {}),
			...(a.agent ? { agent: a.agent } : {}),
			...(a.activity ? { activity: a.activity } : {}),
			...(a.cost !== undefined ? { cost: a.cost } : {}),
		})),
		jobs: (live?.jobs ?? []).map(j => ({ label: j.label, status: j.status, elapsedMs: now - j.startedAt })),
		wakes: {
			queued: pendingWakes.length,
			...(pendingWakes[0] ? { nextAt: pendingWakes[0].dueAt, nextPrompt: pendingWakes[0].prompt } : {}),
		},
		routines: routines ?? [],
		...(workspace ? { workspace } : {}),
		skills: bot.skills ?? skillsRead(events),
		...(typeof obs?.model === "string" ? { model: obs.model } : {}),
		...(ctx !== undefined ? { contextPercent: ctx } : {}),
		watchers: live?.clients ?? [],
		pendingApprovals: row.pendingApprovals,
		unreadHandoffs: handoffs,
	});
}

/** Whether any bot exists, at the cost of one `readdir` (none while the root is missing). */
export async function anyBots(root: string): Promise<boolean> {
	try {
		return (await fs.readdir(root)).some(e => e.startsWith("bot-"));
	} catch {
		return false;
	}
}

function readTodos(value: unknown): Array<{ content: string; status: string }> {
	const out: Array<{ content: string; status: string }> = [];
	const phases = isRecord(value) && Array.isArray(value.phases) ? value.phases : [];
	for (const phase of phases)
		if (isRecord(phase) && Array.isArray(phase.tasks))
			for (const t of phase.tasks)
				if (isRecord(t))
					out.push({ content: oneLine(String(t.content ?? "")), status: String(t.status ?? "pending") });
	return out;
}

/** A live host's status and its subagents (usage filled from their session files where missing). */
async function observe(deps: BotPanelDeps, botId: BotId): Promise<LiveHost & { host?: BotHost }> {
	const host = await deps.host(botId);
	if (!host) return { down: true };
	const [status, listed, todoValue, jobValue, clientValue] = await Promise.all([
		ask(deps, host, { op: "status" }),
		ask(deps, host, { op: "subagents" }),
		ask(deps, host, { op: "todos" }),
		ask(deps, host, { op: "jobs" }),
		ask(deps, host, { op: "clients" }),
	]);
	const observation = isRecord(status) && isRecord(status.observation) ? status.observation : undefined;
	const todos = readTodos(todoValue);
	const jobs = (isRecord(jobValue) && Array.isArray(jobValue.jobs) ? jobValue.jobs : []).flatMap(j =>
		isRecord(j) && j.status === "running" && typeof j.startedAt === "number"
			? [{ label: String(j.label ?? j.id ?? "job"), status: "running", startedAt: j.startedAt }]
			: [],
	);
	const clients = (isRecord(clientValue) && Array.isArray(clientValue.clients) ? clientValue.clients : []).flatMap(c =>
		isRecord(c) && typeof c.command === "string"
			? [
					{
						command: c.command,
						...(typeof c.pid === "number" ? { pid: c.pid } : {}),
						...(typeof c.since === "number" ? { since: c.since } : {}),
					},
				]
			: [],
	);
	const subagents =
		isRecord(listed) && Array.isArray(listed.subagents)
			? await deps.fillSubagentUsage(readSubagentRows(listed))
			: undefined;
	return {
		host,
		todos,
		jobs,
		clients,
		...(observation ? { observation } : { down: true }),
		...(subagents ? { subagents } : {}),
	};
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
			const row = buildRow(
				status,
				events,
				live,
				approvals.length,
				byId.get(status.id)?.pausedReason,
				deps.now(),
				botPolicy(byId.get(status.id) ?? {}),
			);
			Object.assign(row, await runProgress(deps, byId.get(status.id), events));
			row.lines = await rowLines(deps, byId.get(status.id), status, events, live, row);
			return row;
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
	const subagentsValue = await ask(deps, live.host, { op: "subagents" });
	const todos: BotTodo[] = live.todos ?? [];
	const filled = new Map((live.subagents ?? []).map(row => [row.id, row]));
	const subagents: BotSubagent[] = [];
	const listed = isRecord(subagentsValue) && Array.isArray(subagentsValue.subagents) ? subagentsValue.subagents : [];
	for (const s of listed)
		if (isRecord(s) && typeof s.id === "string")
			subagents.push({
				id: s.id,
				status: String(s.status ?? "unknown"),
				...(typeof s.agent === "string" ? { agent: s.agent } : {}),
				...(typeof s.description === "string" ? { description: oneLine(s.description) } : {}),
				...(filled.get(s.id)?.tokens !== undefined ? { tokens: filled.get(s.id)?.tokens } : {}),
				...(filled.get(s.id)?.cost !== undefined ? { cost: filled.get(s.id)?.cost } : {}),
			});
	const row = Object.assign(
		buildRow(status, events, live, approvals.length, bot?.pausedReason, deps.now(), botPolicy(bot ?? {})),
		await runProgress(deps, bot, events),
	);
	row.lines = await rowLines(deps, bot, status, events, live, row);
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
