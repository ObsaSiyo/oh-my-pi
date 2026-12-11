/**
 * `omp automation`: read, follow or control a running session through its local automation endpoint
 * (/loop, /schedule, /goal, the prompt queue, events, subagents, jobs, todos, approvals, cancels,
 * traces, logs), and run unattended automation (bots): records, wakes, routines, the supervisor,
 * the approval inbox and handoffs. `--bot <name>` targets a running bot's host session.
 */
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { type AutomationRequest, type AutomationResult, requestAutomation } from "../automation/local-endpoint";
import { MAX_WAIT_MS } from "../automation/observation";
import { type ApprovalRecord, listBotApprovals } from "../automation/observe-control";
import { automationHelp as commandHelp } from "../cli/command-help";
import { actions as inboxActions } from "../durable/cli/inbox";
import { actions as storeActions } from "../durable/cli/store";
import { actions as supervisorActions } from "../durable/cli/supervisor";
import { actions as surfacesActions } from "../durable/cli/surfaces";
import { actions as wakesActions } from "../durable/cli/wakes";
import { botHost } from "../durable/hosts";
import { openBotStore } from "../durable/store";
import type { BotAction, BotFlags } from "../durable/types";

const ENDPOINT_ACTIONS = [
	"status",
	"events",
	"queue",
	"queue-remove",
	"loop-start",
	"loop-stop",
	"schedule-add",
	"schedule-cancel",
	"goal-set",
	"goal-pause",
	"goal-resume",
	"goal-clear",
	"subagents",
	"subagent-log",
	"jobs",
	"todos",
	"approvals",
	"abort",
	"cancel-subagent",
	"job-cancel",
	"trace",
	"trace-capture",
	"logs",
	"budget-show",
	"budget-raise",
] as const;
type EndpointAction = (typeof ENDPOINT_ACTIONS)[number];

/**
 * Merge action tables; two tables claiming one action name is a programming error, caught when
 * the command loads.
 */
export function mergeActionTables(tables: Record<string, Record<string, BotAction>>): Record<string, BotAction> {
	const merged: Record<string, BotAction> = {};
	const owner: Record<string, string> = {};
	for (const [table, entries] of Object.entries(tables)) {
		for (const [name, action] of Object.entries(entries)) {
			if (Object.hasOwn(merged, name)) {
				throw new Error(`omp automation action "${name}" is defined by both ${owner[name]} and ${table}`);
			}
			merged[name] = action;
			owner[name] = table;
		}
	}
	return merged;
}

const endpointPlaceholder: BotAction = { summary: "", run: async () => 0 };

/** Bot actions; merged against the endpoint action names so neither can shadow the other. */
const BOT_ACTIONS: Record<string, BotAction> = (() => {
	const merged = mergeActionTables({
		endpoint: Object.fromEntries(ENDPOINT_ACTIONS.map(name => [name, endpointPlaceholder])),
		store: storeActions,
		wakes: wakesActions,
		supervisor: supervisorActions,
		inbox: inboxActions,
		surfaces: surfacesActions,
	});
	for (const name of ENDPOINT_ACTIONS) delete merged[name];
	return merged;
})();

/** Flags that never take a value, so `bot-rm --yes alpha` keeps `alpha` positional. */
const BOOLEAN_FLAGS: Record<string, true> = {
	yes: true,
	json: true,
	force: true,
	all: true,
	help: true,
	daemon: true,
	save: true,
	"no-attach": true,
	"dry-run": true,
};

/** Split bot-action argv into the action, its positionals and its flags. */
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
	const names = [...ENDPOINT_ACTIONS, ...Object.keys(BOT_ACTIONS)];
	const width = Math.max(...names.map(k => k.length));
	const rows = Object.entries(BOT_ACTIONS)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, a]) => `  ${name.padEnd(width)}  ${a.summary}`);
	return `Usage: omp automation <action> [args] [--flags]\n\n${commandHelp.description}\n\nSession actions (see --help): ${ENDPOINT_ACTIONS.join(", ")}\n\nBot actions:\n${rows.join("\n")}\n`;
}

export default class Automation extends Command {
	static description = commandHelp.description;
	static strict = false;

	static args = {
		action: Args.string({
			description: `One of: ${ENDPOINT_ACTIONS.join(", ")} (default status); bot actions: ${Object.keys(BOT_ACTIONS).join(", ")}; \`help\` lists them all`,
			required: false,
		}),
	};

	static flags = {
		bot: Flags.string({
			description: "Target a running bot's host session (endpoint actions); filter approvals to one bot",
		}),
		all: Flags.boolean({ description: "Include decided and expired bot inbox items (approvals)" }),
		pid: Flags.integer({ description: "Host process when several sessions publish an endpoint" }),
		session: Flags.string({ description: "Session id from `status`; required for every change" }),
		prompt: Flags.string({
			description: "Prompt to send (queue, schedule-add), repeat (loop-start) or remove (queue-remove)",
		}),
		steer: Flags.boolean({
			description: "Steer the running turn (delivered at its next tool boundary) instead of following up (queue)",
		}),
		queue: Flags.string({
			description: "Queue to remove from (queue-remove)",
			options: ["followUp", "steering"],
			default: "followUp",
		}),
		while: Flags.string({ description: "Keep looping while this shell command succeeds (loop-start)" }),
		until: Flags.string({ description: "Keep looping until this shell command succeeds (loop-start)" }),
		objective: Flags.string({ description: "Goal objective (goal-set)" }),
		iterations: Flags.integer({ description: "Loop bound: number of turns (loop-start)" }),
		minutes: Flags.integer({ description: "Loop bound: minutes (loop-start)" }),
		when: Flags.string({ description: "Due time in /schedule syntax: 2h30m, 14:05 or reset (schedule-add)" }),
		id: Flags.string({ description: "Scheduled prompt id (schedule-cancel), subagent id or job id" }),
		after: Flags.integer({
			description: "Event sequence to read after (events); default 0, or the current one with --follow",
		}),
		wait: Flags.integer({ description: "Seconds to wait for the next event (events), at most 30" }),
		follow: Flags.boolean({ description: "Keep printing events as JSON lines until interrupted (events)" }),
		limit: Flags.integer({ description: "Most entries to return (events, trace, logs)" }),
		"from-byte": Flags.integer({ description: "Transcript byte offset to continue from (subagent-log)" }),
		capture: Flags.string({ description: "start or stop (trace-capture)", options: ["start", "stop"] }),
		"max-bytes": Flags.integer({ description: "Capture size cap in bytes (trace-capture start)" }),
		level: Flags.string({ description: "Lowest log level (logs)", options: ["debug", "info", "warn", "error"] }),
		since: Flags.integer({ description: "Only log lines at or after this epoch ms (logs)" }),
		"request-id": Flags.string({ description: "Idempotency key: a retry with the same key never acts twice" }),
		workflow: Flags.string({ description: "Workflow budget id; default: the session's linked one (budget-*)" }),
		ceiling: Flags.string({ description: "New, higher budget ceiling (budget-raise)" }),
	};

	static examples = [
		"omp automation status",
		"omp automation queue --session <id> --prompt 'run the checks'",
		"omp automation queue --session <id> --steer --prompt 'update your todos'",
		"omp automation loop-start --session <id> --iterations 3 --prompt 'run the checks'",
		"omp automation loop-start --session <id> --minutes 30 --until 'bun test' --prompt 'fix the failing tests'",
		"omp automation loop-stop --session <id>",
		"omp automation queue-remove --session <id> --prompt 'run the checks'",
		"omp automation goal-set --session <id> --objective 'migrate the parser to the new AST'",
		"omp automation goal-pause --session <id>",
		"omp automation schedule-add --session <id> --when 2h --prompt 'summarize progress'",
		"omp automation schedule-cancel --session <id> --id 2",
		"omp automation events --follow",
		"omp automation subagents",
		"omp automation subagent-log --id <subagent-id>",
		"omp automation jobs",
		"omp automation todos",
		"omp automation cancel-subagent --session <id> --id <subagent-id>",
		"omp automation logs --level warn --limit 50",
		"omp automation budget-show",
		"omp automation budget-raise --session <id> --ceiling 20 --request-id raise-1",
		"omp automation bot-create triage --role 'triage new issues' --repo .",
		"omp automation routine-add triage hourly --every 1h --prompt 'triage new issues'",
		"omp automation serve --daemon",
		"omp automation bots",
		"omp automation events --follow --bot triage",
		"omp automation approvals",
		"omp automation approve <id>",
	];

	async run(): Promise<void> {
		const first = this.argv[0];
		if (first === "help") {
			process.stdout.write(usage());
			return;
		}
		if (first !== undefined && Object.hasOwn(BOT_ACTIONS, first)) {
			const { args, flags } = parseBotArgv(this.argv);
			process.exitCode = await BOT_ACTIONS[first].run(args, flags);
			return;
		}
		const { args, flags } = await this.parse(Automation);
		const action = args.action ?? "status";
		if (!(ENDPOINT_ACTIONS as readonly string[]).includes(action)) {
			throw new CliUsageError(`Unknown automation action: ${action} (see omp automation help)`);
		}
		let target: { pid: number | undefined; session: string | undefined };
		try {
			target = await resolveTarget(flags.bot, flags.pid, flags.session);
		} catch (error) {
			process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
			return;
		}
		if (action === "approvals") {
			await listApprovals(flags.bot, target.pid, flags.all === true);
			return;
		}
		if (action === "events" && flags.follow) {
			await followEvents(target.pid, flags.after);
			return;
		}
		const request = automationRequest(action as EndpointAction, { ...flags, session: target.session });
		let result: AutomationResult<unknown>;
		try {
			// A long-poll tells the host who is watching (`clients` op, the Durable bots panel).
			const watching = request.op === "events" && Number(request.waitMs) > 0;
			result = await requestAutomation(watching ? { ...request, client: cliClient() } : request, {
				pid: target.pid,
			});
		} catch (error) {
			process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
			return;
		}
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		if (!result.ok) process.exitCode = 1;
	}
}

/** This CLI process, as the host's `clients` op lists it. */
function cliClient(): { pid: number; argv: string[] } {
	return {
		pid: process.pid,
		argv: ["omp", "automation", ...process.argv.slice(process.argv.indexOf("automation") + 1)],
	};
}

/** Resolve a bot name or id to its id; throws on an unknown bot. */
async function botId(nameOrId: string): Promise<string> {
	const bot = await openBotStore().get(nameOrId);
	if (!bot) throw new Error(`Unknown bot: ${nameOrId}`);
	return bot.id;
}

/**
 * The host and session an endpoint action talks to: `--bot` resolves to the bot's running child
 * host and its session (an explicit `--session` still wins); otherwise `--pid`/`--session` as given.
 */
async function resolveTarget(
	bot: string | undefined,
	pid: number | undefined,
	session: string | undefined,
): Promise<{ pid: number | undefined; session: string | undefined }> {
	if (bot === undefined) return { pid, session };
	const host = await botHost(await botId(bot));
	if (!host) throw new Error(`Bot ${bot} is not running (see omp automation bots)`);
	return { pid: host.pid, session: session ?? host.sessionId };
}

/**
 * `approvals`: one list of the live host's approvals (when a host is reachable) and the persisted
 * bot inbox items (`bot:<kind>`), pending ones unless `all`. A live host that serves a bot already
 * lists that bot's inbox items; each approval appears once.
 */
async function listApprovals(bot: string | undefined, pid: number | undefined, all: boolean): Promise<void> {
	let live: ApprovalRecord[] = [];
	let liveError: string | undefined;
	try {
		const result = await requestAutomation({ op: "approvals" }, { pid });
		if (!result.ok) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			process.exitCode = 1;
			return;
		}
		const value: unknown = result.value;
		const approvals = value && typeof value === "object" ? Reflect.get(value, "approvals") : undefined;
		if (Array.isArray(approvals)) live = approvals as ApprovalRecord[];
	} catch (error) {
		// No host (or an ambiguous one) leaves the persisted inbox, which needs none.
		liveError = error instanceof Error ? error.message : String(error);
	}
	const inbox = (await listBotApprovals(bot === undefined ? undefined : await botId(bot))).filter(
		record => all || record.state === "pending",
	);
	const seen = new Set(live.map(record => record.approvalId));
	const approvals = [...live, ...inbox.filter(record => !seen.has(record.approvalId))];
	const value = liveError === undefined ? { approvals } : { approvals, live: liveError };
	process.stdout.write(`${JSON.stringify({ ok: true, value }, null, 2)}\n`);
}

/** The integer `field` of an endpoint result value, if it has one. */
function numberField(value: unknown, field: string): number | undefined {
	if (!value || typeof value !== "object" || !(field in value)) return undefined;
	const entry: unknown = Reflect.get(value, field);
	return typeof entry === "number" ? entry : undefined;
}

/**
 * `events --follow`: long-poll the journal and print each event as one JSON line. An expired
 * cursor prints a resync line with the current status, then continues from its sequence.
 * A refusal stops following like any other failed request: JSON result on stdout, exit code 1.
 */
async function followEvents(pid: number | undefined, after: number | undefined): Promise<void> {
	class Refused extends Error {}
	const read = async (request: AutomationRequest): Promise<unknown> => {
		const result = await requestAutomation(request.op === "events" ? { ...request, client: cliClient() } : request, {
			pid,
		});
		if (result.ok) return result.value;
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		throw new Refused();
	};
	try {
		let cursor = after ?? numberField(await read({ op: "status" }), "sequence") ?? 0;
		for (;;) {
			const page = await read({ op: "events", after: cursor, waitMs: MAX_WAIT_MS - 5_000 });
			if (!page || typeof page !== "object") return;
			if ("expired" in page && page.expired === true) {
				process.stdout.write(`${JSON.stringify({ type: "resync", status: await read({ op: "status" }) })}\n`);
				cursor = numberField(page, "sequence") ?? cursor;
				continue;
			}
			const events: unknown = "events" in page ? page.events : [];
			if (!Array.isArray(events)) return;
			for (const event of events) {
				process.stdout.write(`${JSON.stringify(event)}\n`);
				cursor = numberField(event, "sequence") ?? cursor;
			}
		}
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		process.exitCode = 1;
	}
}

/** Flags `automationRequest` reads; every field is optional as the CLI parses it. */
export interface AutomationFlags {
	session?: string;
	prompt?: string;
	steer?: boolean;
	queue?: string;
	while?: string;
	until?: string;
	objective?: string;
	iterations?: number;
	minutes?: number;
	when?: string;
	id?: string;
	after?: number;
	wait?: number;
	limit?: number;
	"from-byte"?: number;
	capture?: string;
	"max-bytes"?: number;
	level?: string;
	since?: number;
	workflow?: string;
	ceiling?: string;
	"request-id"?: string;
}

/** The endpoint request for one CLI action; usage errors throw before the host is contacted. */
export function automationRequest(action: string, flags: AutomationFlags): AutomationRequest {
	const sessionId = (): string => {
		if (!flags.session)
			throw new CliUsageError(`automation ${action} requires --session <id> (see automation status)`);
		return flags.session;
	};
	const prompt = (): string => {
		if (!flags.prompt?.trim()) throw new CliUsageError(`automation ${action} requires --prompt`);
		return flags.prompt;
	};
	const id = (): string => {
		if (!flags.id?.trim()) throw new CliUsageError(`automation ${action} requires --id`);
		return flags.id.trim();
	};
	let request: AutomationRequest;
	switch (action) {
		case "status":
			request = { op: "status" };
			break;
		case "loop-start":
			if ((flags.iterations === undefined) === (flags.minutes === undefined)) {
				throw new CliUsageError("automation loop-start requires exactly one of --iterations or --minutes");
			}
			if (flags.while !== undefined && flags.until !== undefined) {
				throw new CliUsageError("automation loop-start accepts only one of --while or --until");
			}
			request = {
				op: "loop_start",
				sessionId: sessionId(),
				prompt: prompt(),
				...(flags.iterations === undefined
					? { durationMs: (flags.minutes ?? 0) * 60_000 }
					: { iterations: flags.iterations }),
				...(flags.while !== undefined ? { condition: { command: flags.while, until: false } } : {}),
				...(flags.until !== undefined ? { condition: { command: flags.until, until: true } } : {}),
			};
			break;
		case "loop-stop":
			request = { op: "loop_stop", sessionId: sessionId() };
			break;
		case "schedule-add":
			if (!flags.when) throw new CliUsageError("automation schedule-add requires --when");
			request = { op: "schedule_add", sessionId: sessionId(), prompt: prompt(), when: flags.when };
			break;
		case "schedule-cancel": {
			const scheduleId = Number(id());
			if (!Number.isSafeInteger(scheduleId)) throw new CliUsageError("--id must be an integer for schedule-cancel");
			request = { op: "schedule_cancel", sessionId: sessionId(), id: scheduleId };
			break;
		}
		case "queue":
			request = {
				op: "queue_prompt",
				sessionId: sessionId(),
				prompt: prompt(),
				...(flags.steer ? { mode: "steer" as const } : {}),
			};
			break;
		case "queue-remove":
			request = {
				op: "queue_remove",
				sessionId: sessionId(),
				prompt: prompt(),
				queue: flags.queue === "steering" ? "steering" : "followUp",
			};
			break;
		case "goal-set":
			if (!flags.objective?.trim()) throw new CliUsageError("automation goal-set requires --objective");
			request = { op: "goal_set", sessionId: sessionId(), objective: flags.objective };
			break;
		case "goal-pause":
			request = { op: "goal_pause", sessionId: sessionId() };
			break;
		case "goal-resume":
			request = { op: "goal_resume", sessionId: sessionId() };
			break;
		case "goal-clear":
			request = { op: "goal_clear", sessionId: sessionId() };
			break;
		case "events":
			request = {
				op: "events",
				after: flags.after ?? 0,
				...(flags.limit === undefined ? {} : { limit: flags.limit }),
				waitMs: Math.min((flags.wait ?? 0) * 1000, MAX_WAIT_MS),
			};
			break;
		case "subagents":
			request = { op: "subagents" };
			break;
		case "subagent-log":
			request = {
				op: "subagent_messages",
				subagentId: id(),
				...(flags["from-byte"] === undefined ? {} : { fromByte: flags["from-byte"] }),
			};
			break;
		case "jobs":
			request = { op: "jobs" };
			break;
		case "todos":
			request = { op: "todos" };
			break;
		case "approvals":
			request = { op: "approvals" };
			break;
		case "abort":
			request = { op: "abort", sessionId: sessionId() };
			break;
		case "cancel-subagent":
			request = { op: "cancel_subagent", sessionId: sessionId(), subagentId: id() };
			break;
		case "job-cancel":
			request = { op: "job_cancel", sessionId: sessionId(), id: id() };
			break;
		case "trace":
			request = { op: "trace", ...(flags.limit === undefined ? {} : { limit: flags.limit }) };
			break;
		case "trace-capture":
			if (!flags.capture) throw new CliUsageError("automation trace-capture requires --capture start|stop");
			request = {
				op: "trace_capture",
				sessionId: sessionId(),
				action: flags.capture,
				...(flags["max-bytes"] === undefined ? {} : { maxBytes: flags["max-bytes"] }),
			};
			break;
		case "logs":
			request = {
				op: "logs",
				...(flags.level ? { level: flags.level } : {}),
				...(flags.since === undefined ? {} : { since: flags.since }),
				...(flags.limit === undefined ? {} : { limit: flags.limit }),
			};
			break;
		case "budget-show":
			request = { op: "budget_show", ...(flags.workflow ? { workflowId: flags.workflow } : {}) };
			break;
		case "budget-raise": {
			const ceiling = Number(flags.ceiling);
			if (!flags.ceiling?.trim() || !Number.isFinite(ceiling) || ceiling <= 0) {
				throw new CliUsageError("automation budget-raise requires --ceiling <positive number>");
			}
			request = {
				op: "budget_raise",
				sessionId: sessionId(),
				ceiling,
				...(flags.workflow ? { workflowId: flags.workflow } : {}),
			};
			break;
		}
		default:
			throw new CliUsageError(`Unknown automation action: ${action}`);
	}
	if (flags["request-id"] && "sessionId" in request) request = { ...request, requestId: flags["request-id"] };
	return request;
}
