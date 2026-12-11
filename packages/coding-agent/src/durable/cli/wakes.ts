/**
 * `omp automation` wake and routine actions: wake, wakes, routine-add, routine-list, routine-pause,
 * routine-resume, routine-rm.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { openInboxItem } from "../inbox";
import { openRoutineStore, type RoutineInput, type RoutineStore } from "../routines";
import { appendBotEvent, botsRoot, openBotStore } from "../store";
import {
	AUTO_REVIEW,
	type BotAction,
	type BotEventType,
	type BotFlags,
	type BotRecord,
	botAutonomy,
	type RoutineRecord,
	type TriggerSpec,
} from "../types";
import { openWakeQueue } from "../wakes";

const ROUTINE_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

const str = (flags: BotFlags, key: string): string | undefined =>
	typeof flags[key] === "string" ? (flags[key] as string) : undefined;

function emit(flags: BotFlags, value: unknown, human: string): void {
	process.stdout.write(flags.json ? `${JSON.stringify(value, null, 2)}\n` : `${human}\n`);
}

function fail(message: string, code = 1): number {
	process.stderr.write(`${message}\n`);
	return code;
}

async function resolve(name: string | undefined): Promise<BotRecord | number> {
	if (!name) return fail("Missing bot name", 2);
	const bot = await openBotStore().get(name);
	return bot ?? fail(`Unknown bot: ${name}`);
}

function openRoutines(): RoutineStore {
	const root = botsRoot();
	const journal = (botId: string, type: BotEventType, data: Record<string, unknown>) => {
		appendBotEvent(botId, type, data).catch(err => logger.warn("bot journal write failed", { err }));
	};
	return openRoutineStore({ root, queue: openWakeQueue({ root, journal }), journal });
}

/** The wake `id` (of `--bot`'s queue when given); an exit code when it is missing or another bot's. */
async function findWake(queue: ReturnType<typeof openWakeQueue>, id: string | undefined, botName?: string) {
	if (!id) return fail("Missing wake id", 2);
	let botId: string | undefined;
	if (botName) {
		const bot = await resolve(botName);
		if (typeof bot === "number") return bot;
		botId = bot.id;
	}
	const wake = queue.get(id);
	if (!wake || (botId && wake.botId !== botId)) return fail(`Unknown wake: ${id}${botName ? ` for ${botName}` : ""}`);
	return wake;
}

/** `15m`, `2h`, `30s`, `1d` or plain milliseconds. */
export function parseDuration(text: string): number | undefined {
	const m = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
	if (!m) return undefined;
	const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "ms"]!;
	return Number(m[1]) * unit;
}

function scheduleFromFlags(flags: BotFlags): RoutineRecord["schedule"] | string {
	const every = str(flags, "every");
	if (every) {
		const everyMs = parseDuration(every);
		return everyMs === undefined ? `Invalid --every: ${every}` : { kind: "interval", everyMs };
	}
	const cron = str(flags, "cron");
	if (cron) return { kind: "cron", expr: cron };
	let trigger: TriggerSpec | undefined;
	if (str(flags, "file")) trigger = { kind: "file", path: str(flags, "file")! };
	else if (str(flags, "git")) trigger = { kind: "git_push", repo: str(flags, "git")!, branch: str(flags, "branch") };
	else if (str(flags, "webhook")) trigger = { kind: "webhook", name: str(flags, "webhook")! };
	else if (flags.message !== undefined) trigger = { kind: "message", from: str(flags, "message") };
	return trigger
		? { kind: "trigger", trigger }
		: "One of --every, --cron, --file, --git, --webhook, --message is required";
}

function describeSchedule(s: RoutineRecord["schedule"]): string {
	if (s.kind === "interval") return `every ${s.everyMs}ms`;
	if (s.kind === "cron") return `cron "${s.expr}"`;
	const t = s.trigger;
	switch (t.kind) {
		case "file":
			return `on file ${t.path}`;
		case "git_push":
			return `on push ${t.repo}${t.branch ? `@${t.branch}` : ""}`;
		case "webhook":
			return `on webhook ${t.name}`;
		case "message":
			return `on message${t.from ? ` from ${t.from}` : ""}`;
	}
}

function routineOp(op: "pauseRoutine" | "resumeRoutine" | "removeRoutine", action: string, verb: string): BotAction {
	return {
		summary: `${action}: omp automation ${action} <bot> <routine> (marks it ${verb})`,
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			if (!args[1]) return fail("Missing routine name", 2);
			try {
				const r = openRoutines()[op](args[1], bot.id);
				emit(flags, r, `Routine ${r.name} ${verb}`);
				return 0;
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	};
}

export const actions: Record<string, BotAction> = {
	wake: {
		summary: "Queue a wake: omp automation wake <bot> <prompt...> [--at <epoch ms> | --in 10m] [--request-id id]",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			const prompt = args.slice(1).join(" ");
			if (!prompt) return fail("Missing prompt", 2);
			const at = str(flags, "at");
			const delay = str(flags, "in");
			const delayMs = delay === undefined ? 0 : parseDuration(delay);
			if (delayMs === undefined) return fail(`Invalid --in: ${delay}`, 2);
			const dueAt = at === undefined ? Date.now() + delayMs : Number(at);
			if (!Number.isFinite(dueAt)) return fail(`Invalid --at: ${at}`, 2);
			const wake = openRoutines().queue.enqueueWake(bot.id, {
				dueAt,
				source: { kind: "manual" },
				prompt,
				requestId: str(flags, "request-id"),
			});
			emit(flags, wake, `Queued ${wake.id} for ${new Date(wake.dueAt).toISOString()}`);
			return 0;
		},
	},
	wakes: {
		summary: "List wakes: omp automation wakes [bot] [--all]",
		async run(args, flags) {
			let botId: string | undefined;
			if (args[0]) {
				const bot = await resolve(args[0]);
				if (typeof bot === "number") return bot;
				botId = bot.id;
			}
			const wakes = openRoutines()
				.queue.list(botId)
				.filter(w => flags.all || w.status === "pending" || w.status === "delivering");
			emit(
				flags,
				wakes,
				wakes.length === 0
					? "No wakes"
					: wakes
							.map(
								w =>
									`${w.id}  ${w.botId}  ${w.status.padEnd(10)} ${new Date(w.dueAt).toISOString()}  ${w.source.kind}  ${w.prompt.split("\n")[0].slice(0, 60)}`,
							)
							.join("\n"),
			);
			return 0;
		},
	},
	"wake-cancel": {
		summary: "Cancel a pending wake: omp automation wake-cancel <wakeId> [--bot <name>]",
		async run(args, flags) {
			const queue = openRoutines().queue;
			const found = await findWake(queue, args[0], str(flags, "bot"));
			if (typeof found === "number") return found;
			try {
				const wake = queue.cancel(found.id);
				emit(flags, wake, `Cancelled ${wake.id}`);
				return 0;
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	},
	"wake-retime": {
		summary:
			"Reschedule a pending wake: omp automation wake-retime <wakeId> (--at <epoch ms> | --in 10m) [--bot <name>]",
		async run(args, flags) {
			const at = str(flags, "at");
			const delay = str(flags, "in");
			if ((at === undefined) === (delay === undefined)) return fail("Give exactly one of --at or --in", 2);
			const delayMs = delay === undefined ? 0 : parseDuration(delay);
			if (delayMs === undefined) return fail(`Invalid --in: ${delay}`, 2);
			const dueAt = at === undefined ? Date.now() + delayMs : Number(at);
			if (!Number.isFinite(dueAt)) return fail(`Invalid --at: ${at}`, 2);
			const queue = openRoutines().queue;
			const found = await findWake(queue, args[0], str(flags, "bot"));
			if (typeof found === "number") return found;
			try {
				const wake = queue.retime(found.id, dueAt);
				emit(flags, wake, `Moved ${wake.id} to ${new Date(wake.dueAt).toISOString()}`);
				return 0;
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	},
	"routine-add": {
		summary:
			"Add a routine (a supervised bot needs an inbox approval): omp automation routine-add <bot> <name> --prompt <text> (--every 15m | --cron '<expr>' | --file p | --git repo [--branch b] | --webhook n | --message [from]) [--catch-up run_once|skip|run_all] [--catch-up-max n] [--effects a,b] [--budget n] [--goal] [--approval <inbox id>]",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			const name = args[1];
			const prompt = str(flags, "prompt");
			if (!name || !prompt)
				return fail("Usage: omp automation routine-add <bot> <name> --prompt <text> --every 15m", 2);
			const schedule = scheduleFromFlags(flags);
			if (typeof schedule === "string") return fail(schedule, 2);
			const catchUp = str(flags, "catch-up") ?? "run_once";
			if (catchUp !== "run_once" && catchUp !== "skip" && catchUp !== "run_all") {
				return fail(`Invalid --catch-up: ${catchUp}`, 2);
			}
			const input: RoutineInput = {
				name,
				schedule,
				prompt,
				goal: flags.goal === true ? true : undefined,
				catchUp,
				catchUpMax: str(flags, "catch-up-max") === undefined ? undefined : Number(str(flags, "catch-up-max")),
				allowedEffects: str(flags, "effects")
					?.split(",")
					.map(e => e.trim())
					.filter(Boolean),
				perRunBudget: str(flags, "budget") === undefined ? undefined : Number(str(flags, "budget")),
			};
			const approval = str(flags, "approval");
			if (!approval && botAutonomy(bot) === "full") {
				// The owner at the CLI decides now; a bot creating its own routine is auto-review.
				const decidedBy = process.env.OMP_BOT_ID ? AUTO_REVIEW : "owner";
				try {
					const r = await openRoutines().createRoutine(bot.id, input, { decidedBy });
					await appendBotEvent(bot.id, "approval_end", {
						kind: "routine",
						title: `Create routine ${name} (${describeSchedule(schedule)})`,
						status: "approved",
						by: decidedBy,
						decidedBy,
						...(decidedBy === AUTO_REVIEW ? { auto: true } : {}),
						routineId: r.id,
					});
					emit(flags, r, `Routine ${r.name} (${r.id}) ${describeSchedule(r.schedule)}`);
					return 0;
				} catch (err) {
					return fail(err instanceof Error ? err.message : String(err));
				}
			}
			if (!approval) {
				const item = await openInboxItem(bot.id, {
					kind: "routine",
					title: `Create routine ${name} (${describeSchedule(schedule)})`,
					effect: JSON.stringify(input).slice(0, 4000),
					ttlMs: ROUTINE_APPROVAL_TTL_MS,
				});
				emit(
					flags,
					item,
					`Approval needed: inbox item ${item.id}. Approve it, then rerun with --approval ${item.id}`,
				);
				return 3;
			}
			try {
				const r = await openRoutines().createRoutine(bot.id, input, approval);
				emit(flags, r, `Routine ${r.name} (${r.id}) ${describeSchedule(r.schedule)}`);
				return 0;
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	},
	"routine-list": {
		summary: "List routines: omp automation routine-list [bot]",
		async run(args, flags) {
			let botId: string | undefined;
			if (args[0]) {
				const bot = await resolve(args[0]);
				if (typeof bot === "number") return bot;
				botId = bot.id;
			}
			const list = openRoutines().listRoutines(botId);
			emit(
				flags,
				list,
				list.length === 0
					? "No routines"
					: list
							.map(
								r =>
									`${r.name.padEnd(20)} ${(r.enabled ? "enabled" : "paused").padEnd(8)} ${r.botId}  ${describeSchedule(r.schedule)}  catch-up ${r.catchUp}`,
							)
							.join("\n"),
			);
			return 0;
		},
	},
	"routine-pause": routineOp("pauseRoutine", "routine-pause", "paused"),
	"routine-resume": routineOp("resumeRoutine", "routine-resume", "resumed"),
	"routine-rm": routineOp("removeRoutine", "routine-rm", "removed"),
};
