/**
 * Read or control /loop, /schedule, /goal and the prompt queue in a running interactive session through its local automation endpoint.
 */
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { automationHelp as commandHelp } from "../cli/command-help";
import { type AutomationRequest, type AutomationResult, requestAutomation } from "../automation/local-endpoint";

const ACTIONS = [
	"status",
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
] as const;

export default class Automation extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description:
				"status (default), queue, queue-remove, loop-start, loop-stop, schedule-add, schedule-cancel, goal-set, goal-pause, goal-resume or goal-clear",
			required: false,
			options: [...ACTIONS],
		}),
	};

	static flags = {
		pid: Flags.integer({ description: "Host process when several sessions publish an endpoint" }),
		session: Flags.string({ description: "Session id from `status`; required for every change" }),
		prompt: Flags.string({
			description: "Prompt to send (queue, schedule-add), repeat (loop-start) or remove (queue-remove)",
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
		id: Flags.integer({ description: "Scheduled prompt id (schedule-cancel)" }),
	};

	static examples = [
		"omp automation status",
		"omp automation queue --session <id> --prompt 'run the checks'",
		"omp automation loop-start --session <id> --iterations 3 --prompt 'run the checks'",
		"omp automation loop-start --session <id> --minutes 30 --until 'bun test' --prompt 'fix the failing tests'",
		"omp automation loop-stop --session <id>",
		"omp automation queue-remove --session <id> --prompt 'run the checks'",
		"omp automation goal-set --session <id> --objective 'migrate the parser to the new AST'",
		"omp automation goal-pause --session <id>",
		"omp automation schedule-add --session <id> --when 2h --prompt 'summarize progress'",
		"omp automation schedule-cancel --session <id> --id 2",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Automation);
		const action = (args.action ?? "status") as (typeof ACTIONS)[number];
		const sessionId = (): string => {
			if (!flags.session)
				throw new CliUsageError(`automation ${action} requires --session <id> (see automation status)`);
			return flags.session;
		};
		const prompt = (): string => {
			if (!flags.prompt?.trim()) throw new CliUsageError(`automation ${action} requires --prompt`);
			return flags.prompt;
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
			case "schedule-cancel":
				if (flags.id === undefined) throw new CliUsageError("automation schedule-cancel requires --id");
				request = { op: "schedule_cancel", sessionId: sessionId(), id: flags.id };
				break;
			case "queue":
				request = { op: "queue_prompt", sessionId: sessionId(), prompt: prompt() };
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
		}
		let result: AutomationResult<unknown>;
		try {
			result = await requestAutomation(request, { pid: flags.pid });
		} catch (error) {
			process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
			return;
		}
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		if (!result.ok) process.exitCode = 1;
	}
}
