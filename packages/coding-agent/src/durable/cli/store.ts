/**
 * `omp bot` record actions: create, list, show, rm, rename, memory, artifacts.
 */
import { listArtifacts, readArtifact } from "../artifacts";
import { deleteMemory, editMemory, listMemory, type MemoryKind, memoryContext, writeMemory } from "../memory";
import { botsRoot, openBotStore } from "../store";
import type { BotAction, BotFlags, BotRecord } from "../types";
import { gitWorktreeAdapter } from "../workspace";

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

function describeBot(b: BotRecord): string {
	return `${b.name.padEnd(20)} ${b.state.padEnd(16)} ${b.id}  ${b.cwd}`;
}

export const actions: Record<string, BotAction> = {
	create: {
		summary:
			"Create a bot: omp bot create <name> --role <text> [--repo <git repo> | --cwd <dir>] [--model m] [--thinking t] [--tools a,b] [--workflow id]",
		async run(args, flags) {
			const [name] = args;
			const role = str(flags, "role");
			if (!name || role === undefined) return fail("Usage: omp bot create <name> --role <text> [--repo <path>]", 2);
			const repo = str(flags, "repo");
			const store = openBotStore();
			let bot: BotRecord;
			try {
				bot = await store.create({
					name,
					role,
					cwd: repo ? "" : (str(flags, "cwd") ?? process.cwd()),
					repo,
					model: str(flags, "model"),
					thinking: str(flags, "thinking"),
					toolAllowlist: str(flags, "tools")
						?.split(",")
						.map(t => t.trim())
						.filter(Boolean),
					workflowId: str(flags, "workflow"),
				});
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
			if (repo) {
				try {
					const ws = await gitWorktreeAdapter.create({
						botId: bot.id,
						name,
						repo,
						dir: `${store.paths(bot.id).dir}/workspace`,
					});
					bot = await store.update(bot.id, { cwd: ws.cwd }, bot.revision);
				} catch (err) {
					await store.remove(bot.id);
					return fail(`Could not create the worktree: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			emit(flags, bot, `Created ${bot.name} (${bot.id}) in ${bot.cwd}`);
			return 0;
		},
	},
	list: {
		summary: "List bots: omp bot list [--json]",
		async run(_args, flags) {
			const bots = await openBotStore().list();
			emit(flags, bots, bots.length ? bots.map(describeBot).join("\n") : `No bots in ${botsRoot()}`);
			return 0;
		},
	},
	show: {
		summary: "Show a bot with its memory and artifact counts: omp bot show <name> [--json]",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			const memory = await listMemory(bot.id);
			const artifacts = await listArtifacts(bot.id);
			const human = [
				describeBot(bot),
				`role: ${bot.role}`,
				bot.repo ? `repo: ${bot.repo}` : undefined,
				bot.model ? `model: ${bot.model}` : undefined,
				bot.workflowId ? `workflow: ${bot.workflowId}` : undefined,
				bot.sessionFile ? `session: ${bot.sessionFile}` : undefined,
				`memory: ${memory.length} entries, artifacts: ${artifacts.length}`,
			]
				.filter(Boolean)
				.join("\n");
			emit(flags, { bot, memory: memory.length, artifacts: artifacts.length }, human);
			return 0;
		},
	},
	rm: {
		summary: "Delete a bot, its records and its worktree: omp bot rm <name> --yes",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			if (!flags.yes) {
				return fail(
					`This deletes ${bot.name}'s records${bot.repo ? " and its worktree" : ""}; rerun with --yes`,
					2,
				);
			}
			if (bot.repo) await gitWorktreeAdapter.remove({ cwd: bot.cwd, repo: bot.repo });
			await openBotStore().remove(bot.id);
			emit(flags, { removed: bot.id }, `Removed ${bot.name}`);
			return 0;
		},
	},
	rename: {
		summary: "Rename a bot: omp bot rename <name> <new-name>",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			if (!args[1]) return fail("Usage: omp bot rename <name> <new-name>", 2);
			try {
				const next = await openBotStore().update(bot.id, { name: args[1] }, bot.revision);
				emit(flags, next, `Renamed ${bot.name} to ${next.name}`);
				return 0;
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	},
	memory: {
		summary:
			"Inspect or edit a bot's memory: omp bot memory <name> [list | context | add --kind fact|note|link [--key k] --text t | edit <id> --text t | rm <id>]",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			const [, sub = "list", id] = args;
			try {
				switch (sub) {
					case "list": {
						const entries = await listMemory(bot.id);
						const human = entries
							.map(e => {
								const source = e.source.ref ? `${e.source.kind}:${e.source.ref}` : e.source.kind;
								const label = e.key ? `${e.kind} ${e.key}` : e.kind;
								return `${e.id}  [${label}] ${e.text}  (${source}, ${new Date(e.updatedAt).toISOString()})`;
							})
							.join("\n");
						emit(flags, entries, human || "No memory");
						return 0;
					}
					case "context": {
						const block = await memoryContext(bot.id);
						emit(flags, { context: block }, block || "No memory");
						return 0;
					}
					case "add": {
						const kind = (str(flags, "kind") ?? "note") as MemoryKind;
						const text = str(flags, "text");
						if (!["fact", "note", "link"].includes(kind) || text === undefined) {
							return fail("Usage: omp bot memory <name> add --kind fact|note|link [--key k] --text t", 2);
						}
						const entry = await writeMemory(bot.id, {
							kind,
							key: str(flags, "key"),
							text,
							source: { kind: "owner" },
						});
						emit(flags, entry, `Added ${entry.id}`);
						return 0;
					}
					case "edit": {
						const text = str(flags, "text");
						if (!id || text === undefined) return fail("Usage: omp bot memory <name> edit <id> --text t", 2);
						const entry = await editMemory(bot.id, id, text);
						emit(flags, entry, `Edited ${entry.id}`);
						return 0;
					}
					case "rm": {
						if (!id) return fail("Usage: omp bot memory <name> rm <id>", 2);
						await deleteMemory(bot.id, id);
						emit(flags, { removed: id }, `Removed ${id}`);
						return 0;
					}
					default:
						return fail(`Unknown memory action: ${sub}`, 2);
				}
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	},
	artifacts: {
		summary: "List a bot's artifacts or print one: omp bot artifacts <name> [show <artifact> [--version n]]",
		async run(args, flags) {
			const bot = await resolve(args[0]);
			if (typeof bot === "number") return bot;
			if (args[1] === "show") {
				if (!args[2]) return fail("Usage: omp bot artifacts <name> show <artifact> [--version n]", 2);
				const v = str(flags, "version");
				try {
					const found = await readArtifact(bot.id, args[2], v === undefined ? undefined : Number(v));
					if (flags.json) emit(flags, { meta: found.meta, version: found.version }, "");
					else process.stdout.write(found.content);
					return 0;
				} catch (err) {
					return fail(err instanceof Error ? err.message : String(err));
				}
			}
			const list = await listArtifacts(bot.id);
			const human = list
				.map(a => {
					const cur = a.versions.find(v => v.version === a.current);
					const prov = cur?.provenance.runId ? ` run ${cur.provenance.runId}` : "";
					return `${a.name}  v${a.current} (${a.versions.length} versions)${prov}`;
				})
				.join("\n");
			emit(flags, list, human || "No artifacts");
			return 0;
		},
	},
};
