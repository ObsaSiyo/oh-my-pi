/**
 * `omp automation` actions for the supervisor (D4), long-running goals (D7) and takeover (D9).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnManagedChild } from "../../daemon/children";
import { daemonClient } from "../../daemon/client";
import { BOTS_MODULE_KIND, BOTS_SUPERVISOR_KEY } from "../../daemon/modules/bots";
import { installLaunchAgent, LAUNCHD_LABEL, launchAgentPath, uninstallLaunchAgent } from "../launchd";
import { handback, hostSupervisor, ompCommand, readSupervisorStatus, requestTakeover } from "../runner";
import { botsRoot, openBotStore } from "../store";
import type { BotAction, BotFlags } from "../types";
import { openWakeQueue } from "../wakes";

function fail(message: string): number {
	process.stderr.write(`${message}\n`);
	return 1;
}

async function guarded(fn: () => Promise<number>): Promise<number> {
	try {
		return await fn();
	} catch (err) {
		return fail(err instanceof Error ? err.message : String(err));
	}
}

function print(flags: BotFlags, value: unknown, human: string): number {
	process.stdout.write(`${flags.json ? JSON.stringify(value, null, 2) : human}\n`);
	return 0;
}

/** Foreground, daemon-less supervisor until SIGINT/SIGTERM (`omp automation serve`, the launchd entry). */
async function serveForeground(): Promise<number> {
	const hosted = await hostSupervisor({ mode: "serve", host: { spawn: spawnManagedChild } });
	process.stderr.write(`bot supervisor running (pid ${process.pid})\n`);
	const { promise, resolve } = Promise.withResolvers<string>();
	process.once("SIGINT", () => resolve("SIGINT"));
	process.once("SIGTERM", () => resolve("SIGTERM"));
	const reason = await promise;
	await hosted.supervisor.stop(reason);
	hosted.release();
	return 0;
}

/** Start the supervisor as the omp daemon's persistent `bots` unit. */
async function serveInDaemon(flags: BotFlags): Promise<number> {
	const client = await daemonClient();
	const result = await client.open({
		kind: BOTS_MODULE_KIND,
		scope: { kind: "global" },
		key: BOTS_SUPERVISOR_KEY,
		lease: false,
	});
	return print(
		flags,
		result.unit,
		`bot supervisor unit ${result.unit.id} (${result.created ? "started" : "running"})`,
	);
}

export const actions: Record<string, BotAction> = {
	serve: {
		summary: "Run the bot supervisor in the foreground (--daemon: as an omp daemon unit)",
		run: (_args, flags) => guarded(() => (flags.daemon ? serveInDaemon(flags) : serveForeground())),
	},
	"supervisor-status": {
		summary: "Show the supervisor's health and launchd install state",
		run: (_args, flags) =>
			guarded(async () => {
				const status = await readSupervisorStatus();
				const installed = fs.existsSync(launchAgentPath());
				const value = { running: status !== undefined, ...status, launchd: { label: LAUNCHD_LABEL, installed } };
				const human = status
					? `supervisor running: pid ${status.pid} (${status.mode}), ${status.children.length} child(ren), heartbeat ${new Date(status.heartbeatAt).toISOString()}`
					: "supervisor not running";
				return print(flags, value, `${human}\nlaunchd agent: ${installed ? "installed" : "not installed"}`);
			}),
	},
	install: {
		summary: "Install the supervisor as a launchd user agent (macOS)",
		run: (_args, flags) =>
			guarded(async () => {
				if (process.platform !== "darwin")
					return fail(
						"`omp automation install` is macOS-only; run `omp automation serve` under your service manager instead.",
					);
				const omp = ompCommand();
				const env: Record<string, string> = {};
				for (const key of ["PATH", "HOME", "PI_CODING_AGENT_DIR"]) {
					const value = process.env[key];
					if (value) env[key] = value;
				}
				const file = await installLaunchAgent({
					program: [omp.application, ...omp.args, "automation", "serve"],
					logFile: path.join(botsRoot(), "supervisor.log"),
					env,
				});
				return print(flags, { file, label: LAUNCHD_LABEL }, `installed ${file}`);
			}),
	},
	uninstall: {
		summary: "Remove the supervisor's launchd user agent",
		run: (_args, flags) =>
			guarded(async () => {
				const removed = await uninstallLaunchAgent({});
				return print(flags, { removed }, removed ? "uninstalled" : "not installed");
			}),
	},
	"run-now": {
		summary: "Queue a manual wake due now: run-now <bot> <prompt…>",
		run: (args, flags) =>
			guarded(async () => {
				const [idOrName, ...words] = args;
				const prompt = typeof flags.prompt === "string" ? flags.prompt : words.join(" ");
				if (!idOrName || !prompt) return fail("usage: omp automation run-now <bot> <prompt>");
				const bot = await openBotStore().get(idOrName);
				if (!bot) return fail(`Unknown bot: ${idOrName}`);
				const wake = openWakeQueue({ root: botsRoot() }).enqueueWake(bot.id, {
					dueAt: Date.now(),
					source: { kind: "manual" },
					prompt,
				});
				const live = await readSupervisorStatus();
				return print(
					flags,
					wake,
					`queued wake ${wake.id} for ${bot.name}${live ? "" : " (no supervisor running: start `omp automation serve`)"}`,
				);
			}),
	},
	takeover: {
		summary: "Pause unattended work and open the bot's session; leaving hands it back (--no-attach: just pause)",
		run: (args, flags) =>
			guarded(async () => {
				const idOrName = args[0];
				if (!idOrName) return fail("usage: omp automation takeover <bot>");
				const taken = await requestTakeover(idOrName);
				if (flags.attach === false || flags["no-attach"]) {
					const resume = taken.sessionFile
						? `cd ${taken.cwd} && omp --resume ${taken.sessionFile}`
						: `cd ${taken.cwd} && omp`;
					return print(
						flags,
						taken,
						`taken over; resume with: ${resume}\nhand back with: omp automation handback ${idOrName}`,
					);
				}
				const omp = ompCommand();
				const child = Bun.spawn(
					[omp.application, ...omp.args, ...(taken.sessionFile ? ["--resume", taken.sessionFile] : [])],
					{ cwd: taken.cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" },
				);
				const code = await child.exited;
				await handback(idOrName);
				process.stderr.write(`handed ${idOrName} back to the supervisor\n`);
				return code;
			}),
	},
	handback: {
		summary: "Resume unattended work after a takeover",
		run: (args, flags) =>
			guarded(async () => {
				const idOrName = args[0];
				if (!idOrName) return fail("usage: omp automation handback <bot>");
				const bot = await handback(idOrName);
				return print(flags, bot, `${bot.name} handed back`);
			}),
	},
};
