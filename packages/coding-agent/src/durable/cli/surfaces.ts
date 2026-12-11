/**
 * `omp bot` actions for agent-to-agent work, activity surfaces and the HTTP adapter (D10, D12, D13).
 */
import * as path from "node:path";
import { budgetSnapshot } from "../../budget/visibility";
import { type ArtifactRef, type CollabDeps, createGroup, groupSend, sendHandoff } from "../collab";
import { addToken, HTTP_OPS, removeToken, setAdapterEnabled } from "../http-adapter";
import { appendBotEvent, botsRoot, openBotStore, readBotEvents } from "../store";
import { openRoutineStore } from "../routines";
import { followEvents, formatEvent, formatStatusRow, nextRoutineFire, type SurfaceDeps, statusRows } from "../surfaces";
import type { BotAction, BotFlags } from "../types";
import { openWakeQueue } from "../wakes";

/** Collab dependencies against the real store and wake queue. */
export function defaultCollabDeps(root: string = botsRoot()): CollabDeps {
	const store = openBotStore(root);
	const queue = openWakeQueue({ root });
	return {
		getBot: id => store.get(id),
		enqueueWake: (botId, input) => queue.enqueueWake(botId, input),
		appendBotEvent: (botId, type, data) => appendBotEvent(botId, type, data, { root }),
		groupsFile: path.join(root, "groups.json"),
		now: Date.now,
		newId: () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
	};
}

/** Surface dependencies against the real store, wake queue, journal and budget envelopes. */
export function defaultSurfaceDeps(root: string = botsRoot()): SurfaceDeps {
	const store = openBotStore(root);
	const queue = openWakeQueue({ root });
	return {
		listBots: () => store.list(),
		pendingWakes: id => queue.list(id),
		readEvents: (id, limit) => readBotEvents(id, { root, limit }),
		budget: workflowId => budgetSnapshot(workflowId),
		nextRoutineFire: id =>
			nextRoutineFire(openRoutineStore({ root, queue }).listRoutines(id), queue.list(id), Date.now()),
	};
}

function list(flag: BotFlags[string]): string[] {
	return typeof flag === "string"
		? flag
				.split(",")
				.map(s => s.trim())
				.filter(Boolean)
		: [];
}

function artifacts(flags: BotFlags): ArtifactRef[] {
	return list(flags.artifact).map(p => ({ path: p }));
}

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

export const actions: Record<string, BotAction> = {
	status: {
		summary: "List bots with state, next wake, budget and last result",
		run: (_args, flags) =>
			guarded(async () => {
				const rows = await statusRows(defaultSurfaceDeps());
				return print(flags, rows, rows.length ? rows.map(formatStatusRow).join("\n") : "No bots.");
			}),
	},
	send: {
		summary: "Hand off a message to a bot: send <from> <to> <text> [--artifact a,b]",
		run: (args, flags) =>
			guarded(async () => {
				const [from, to, ...rest] = args;
				if (!from || !to || rest.length === 0)
					return fail("Usage: omp bot send <from> <to> <text> [--artifact a,b]");
				const { handoff, wake } = await sendHandoff(defaultCollabDeps(), {
					from,
					to,
					text: rest.join(" "),
					artifacts: artifacts(flags),
				});
				return print(
					flags,
					{ handoff, wakeId: wake.id },
					`Handoff ${handoff.id} → ${handoff.to} (wake ${wake.id})`,
				);
			}),
	},
	"group-create": {
		summary: "Create a group of 2–6 bots: group-create <name> <bot>...",
		run: (args, flags) =>
			guarded(async () => {
				const [name, ...members] = args;
				if (!name) return fail("Usage: omp bot group-create <name> <bot>...");
				const group = await createGroup(defaultCollabDeps(), name, members);
				return print(flags, group, `Group ${group.name} (${group.id}): ${group.members.join(", ")}`);
			}),
	},
	"group-send": {
		summary: "Hand off to every other group member: group-send <group> <from> <text> [--artifact a,b]",
		run: (args, flags) =>
			guarded(async () => {
				const [group, from, ...rest] = args;
				if (!group || !from || rest.length === 0)
					return fail("Usage: omp bot group-send <group> <from> <text> [--artifact a,b]");
				const sent = await groupSend(defaultCollabDeps(), {
					group,
					from,
					text: rest.join(" "),
					artifacts: artifacts(flags),
				});
				return print(flags, sent, `Handed off to ${sent.map(h => h.to).join(", ")}`);
			}),
	},
	follow: {
		summary: "Show recent journal activity across bots: follow [--bot a,b] [--limit N]",
		run: (_args, flags) =>
			guarded(async () => {
				const deps = defaultSurfaceDeps();
				const bots = await deps.listBots();
				const wanted = list(flags.bot);
				const selected = wanted.length ? bots.filter(b => wanted.includes(b.id) || wanted.includes(b.name)) : bots;
				const limit = typeof flags.limit === "string" ? Number.parseInt(flags.limit, 10) : 50;
				const events = await followEvents(deps, { limit, bots: selected.map(b => b.id) });
				const names = new Map(bots.map(b => [b.id, b.name]));
				return print(
					flags,
					events,
					events.length ? events.map(e => formatEvent(e, names)).join("\n") : "No activity.",
				);
			}),
	},
	"adapter-enable": {
		summary: "Enable the local HTTP adapter (127.0.0.1): adapter-enable [--port N]",
		run: (_args, flags) =>
			guarded(async () => {
				const port = typeof flags.port === "string" ? Number.parseInt(flags.port, 10) : undefined;
				const config = await setAdapterEnabled(botsRoot(), true, port);
				return print(flags, config, `HTTP adapter enabled on 127.0.0.1:${config.port}`);
			}),
	},
	"adapter-disable": {
		summary: "Disable the local HTTP adapter",
		run: (_args, flags) =>
			guarded(async () => {
				const config = await setAdapterEnabled(botsRoot(), false);
				return print(flags, config, "HTTP adapter disabled");
			}),
	},
	"token-add": {
		summary: `Add a device token: token-add <label> --bots a,b|* --ops ${HTTP_OPS.join(",")}`,
		run: (args, flags) =>
			guarded(async () => {
				const [label] = args;
				if (!label) return fail("Usage: omp bot token-add <label> --bots a,b|* --ops op,...");
				const store = openBotStore();
				const bots: string[] = [];
				for (const ref of list(flags.bots)) {
					if (ref === "*") {
						bots.push("*");
						continue;
					}
					const bot = await store.get(ref);
					if (!bot) return fail(`Unknown bot: ${ref}`);
					bots.push(bot.id);
				}
				const { token, record } = await addToken(botsRoot(), { label, bots, ops: list(flags.ops) });
				return print(
					flags,
					{ token, label: record.label, bots: record.bots, ops: record.ops },
					`Token ${record.label} (shown once): ${token}`,
				);
			}),
	},
	"token-rm": {
		summary: "Remove a device token: token-rm <label>",
		run: (args, flags) =>
			guarded(async () => {
				const [label] = args;
				if (!label) return fail("Usage: omp bot token-rm <label>");
				if (!(await removeToken(botsRoot(), label))) return fail(`No token "${label}".`);
				return print(flags, { removed: label }, `Removed token ${label}`);
			}),
	},
};
