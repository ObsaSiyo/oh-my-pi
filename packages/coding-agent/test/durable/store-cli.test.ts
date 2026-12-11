import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import Automation, { mergeActionTables, parseBotArgv } from "../../src/commands/automation";
import { openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";

let tmp: string;
let root: string;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-cli-")));
	root = path.join(tmp, "bots");
	setBotsRoot(root);
});
afterEach(() => {
	setBotsRoot(undefined);
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function omp(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const o = spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
	const e = spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true));
	try {
		process.exitCode = 0;
		let code: number;
		try {
			await new Automation(argv, { bin: "omp", version: "0.0.0", commands: new Map() }).run();
			code = Number(process.exitCode ?? 0);
		} catch (error) {
			err.push(String(error));
			code = 2;
		}
		process.exitCode = 0;
		return { code, out: out.join(""), err: err.join("") };
	} finally {
		o.mockRestore();
		e.mockRestore();
	}
}

describe("omp automation bot argv parsing", () => {
	it("separates positionals, valued flags and boolean flags", () => {
		expect(parseBotArgv(["rm", "--yes", "alpha", "--role=x y", "--model", "m"])).toEqual({
			action: "rm",
			args: ["alpha"],
			flags: { yes: true, role: "x y", model: "m" },
		});
	});
});

describe("omp automation bot store actions", () => {
	it("creates, lists, shows, renames and removes a bot", async () => {
		const created = await omp("bot-create", "alpha", "--role", "be helpful", "--cwd", tmp, "--json");
		expect(created.code).toBe(0);
		const bot = JSON.parse(created.out);
		expect(bot).toMatchObject({ name: "alpha", role: "be helpful", cwd: tmp, state: "idle", autonomy: "full" });

		expect((await omp("bot-create", "alpha", "--role", "r", "--cwd", tmp)).code).toBe(1);
		expect(JSON.parse((await omp("bots", "--json")).out).map((b: { name: string }) => b.name)).toEqual(["alpha"]);
		expect((await omp("bots")).out).toContain("alpha");
		const shown = JSON.parse((await omp("bot-show", "alpha", "--json")).out);
		expect(shown.bot.id).toBe(bot.id);

		expect((await omp("bot-rename", "alpha", "beta")).code).toBe(0);
		expect((await omp("bot-show", "alpha")).code).toBe(1);

		const refused = await omp("bot-rm", "beta");
		expect(refused.code).toBe(2);
		expect(refused.err).toMatch(/--yes/);
		expect((await omp("bot-rm", "beta", "--yes")).code).toBe(0);
		expect(await openBotStore().list()).toEqual([]);
	});

	it("creates a worktree workspace from --repo and removes it on rm --yes", async () => {
		const repo = path.join(tmp, "repo");
		fs.mkdirSync(repo);
		await $`git init -q -b main && git -c user.email=a@b -c user.name=t commit -q --allow-empty -m init`.cwd(repo);
		const bot = JSON.parse((await omp("bot-create", "alpha", "--role", "r", "--repo", repo, "--json")).out);
		expect(bot.repo).toBe(repo);
		expect(fs.existsSync(path.join(bot.cwd, ".git"))).toBe(true);
		expect((await $`git branch --show-current`.cwd(bot.cwd).text()).trim()).toBe("bot/alpha");
		expect((await omp("bot-rm", "alpha", "--yes")).code).toBe(0);
		expect(fs.existsSync(bot.cwd)).toBe(false);
		expect(await $`git worktree list`.cwd(repo).text()).not.toContain(bot.cwd);
	});

	it("manages memory and lists artifacts", async () => {
		await omp("bot-create", "alpha", "--role", "r", "--cwd", tmp);
		const added = await omp("memory", "alpha", "add", "--kind", "fact", "--key", "lang", "--text", "ts", "--json");
		expect(added.code).toBe(0);
		const entry = JSON.parse(added.out);
		expect(entry.source).toEqual({ kind: "owner" });
		expect((await omp("memory", "alpha")).out).toContain("lang");
		expect((await omp("memory", "alpha", "context")).out).toContain("[fact lang] ts");
		expect((await omp("memory", "alpha", "edit", entry.id, "--text", "rust")).code).toBe(0);
		expect((await omp("memory", "alpha", "rm", entry.id)).code).toBe(0);
		expect(JSON.parse((await omp("memory", "alpha", "--json")).out)).toEqual([]);
		expect(JSON.parse((await omp("artifacts", "alpha", "--json")).out)).toEqual([]);
	});

	it("reports unknown actions", async () => {
		const r = await omp("frobnicate");
		expect(r.code).toBe(2);
		expect(r.err).toContain("Unknown automation action: frobnicate");
	});
});

describe("omp automation bot autonomy", () => {
	const savedBotId = process.env.OMP_BOT_ID;
	beforeEach(() => {
		delete process.env.OMP_BOT_ID;
	});
	afterEach(() => {
		if (savedBotId === undefined) delete process.env.OMP_BOT_ID;
		else process.env.OMP_BOT_ID = savedBotId;
	});

	it("adds an owner's routine without --approval under full autonomy, but not when supervised", async () => {
		expect((await omp("bot-create", "alpha", "--role", "r", "--cwd", tmp)).code).toBe(0);
		const added = await omp("routine-add", "alpha", "hourly", "--prompt", "check", "--every", "1h", "--json");
		expect(added.code).toBe(0);
		expect(JSON.parse(added.out)).toMatchObject({ name: "hourly", approvedBy: "owner", enabled: true });

		expect((await omp("bot-set", "alpha", "--autonomy", "supervised")).code).toBe(0);
		const held = await omp("routine-add", "alpha", "daily", "--prompt", "check", "--every", "1d", "--json");
		expect(held.code).toBe(3);
		expect(JSON.parse(held.out)).toMatchObject({ kind: "routine", status: "pending" });
		expect((await omp("bot-set", "alpha", "--autonomy", "sometimes")).code).toBe(2);
	});

	it("caps every new bot at a frugal $10 envelope unless the owner raises it deliberately", async () => {
		const env = (name: string) => JSON.parse(fs.readFileSync(path.join(root, "budgets", `bot-${name}.json`), "utf8"));
		const plain = JSON.parse((await omp("bot-create", "plain", "--role", "r", "--cwd", tmp, "--json")).out);
		expect(plain.workflowId).toBe("bot-plain");
		expect(env("plain")).toMatchObject({ unit: "usd", ceiling: 10, status: "active" });
		const refused = await omp("bot-create", "big", "--role", "r", "--cwd", tmp, "--budget", "25");
		expect(refused.code).toBe(2);
		expect(refused.err).toMatch(/--allow-over-cap/);
		expect(await openBotStore().get("big")).toBeUndefined();
		expect(
			(await omp("bot-create", "big", "--role", "r", "--cwd", tmp, "--budget", "25", "--allow-over-cap")).code,
		).toBe(0);
		expect(env("big").ceiling).toBe(25);
		expect((await omp("bot-set", "plain", "--policy", "standard")).code).toBe(0);
		expect((await openBotStore().get("plain"))?.policy).toBe("standard");
		expect((await omp("bot-set", "plain", "--policy", "wild")).code).toBe(2);
	});

	it("bot-rm closes the envelope its creation made, so the name can be created again, but never a shared one", async () => {
		const status = (id: string) =>
			JSON.parse(fs.readFileSync(path.join(root, "budgets", `${id}.json`), "utf8")).status;
		expect((await omp("bot-create", "again", "--role", "r", "--cwd", tmp, "--budget", "5")).code).toBe(0);
		const bot = await openBotStore().get("again");
		const removed = await omp("bot-rm", "again", "--yes", "--json");
		expect(JSON.parse(removed.out)).toMatchObject({ closedEnvelope: "bot-again" });
		expect(status("bot-again")).toBe("closed");
		expect((await readBotEvents(bot!.id, { root })).some(e => (e.type as string) === "envelope_closed")).toBe(true);
		expect((await omp("bot-create", "again", "--role", "r", "--cwd", tmp, "--budget", "7")).code).toBe(0);
		expect(JSON.parse(fs.readFileSync(path.join(root, "budgets", "bot-again.json"), "utf8"))).toMatchObject({
			status: "active",
			ceiling: 7,
		});

		// A shared envelope, created by another bot, survives its user's removal.
		expect((await omp("bot-create", "owner", "--role", "r", "--cwd", tmp, "--budget", "5")).code).toBe(0);
		expect((await omp("bot-create", "guest", "--role", "r", "--cwd", tmp, "--workflow", "bot-owner")).code).toBe(0);
		expect((await omp("bot-rm", "guest", "--yes")).code).toBe(0);
		expect(status("bot-owner")).toBe("active");
	});

	it("bot-set changes a bot's thinking level, which the supervisor passes to its child", async () => {
		expect((await omp("bot-create", "think", "--role", "r", "--cwd", tmp, "--thinking", "low")).code).toBe(0);
		expect((await omp("bot-set", "think", "--thinking", "high")).code).toBe(0);
		expect((await openBotStore().get("think"))?.thinking).toBe("high");
	});

	it("creates and links an approved budget envelope with --budget", async () => {
		const created = await omp("bot-create", "alpha", "--role", "r", "--cwd", tmp, "--budget", "5", "--json");
		expect(created.code).toBe(0);
		expect(JSON.parse(created.out).workflowId).toBe("bot-alpha");
		const envelope = JSON.parse(fs.readFileSync(path.join(root, "budgets", "bot-alpha.json"), "utf8"));
		expect(envelope).toMatchObject({ workflowId: "bot-alpha", unit: "usd", ceiling: 5, status: "active" });
		expect((await omp("bot-create", "beta", "--role", "r", "--cwd", tmp, "--budget", "-1")).code).toBe(2);
	});
});

describe("omp automation bot action tables", () => {
	it("refuses two slices defining the same action", () => {
		const action = { summary: "s", run: async () => 0 };
		expect(() => mergeActionTables({ store: { status: action }, surfaces: { status: action } })).toThrow(
			/"status" is defined by both store and surfaces/,
		);
		expect(Object.keys(mergeActionTables({ a: { x: action }, b: { y: action } }))).toEqual(["x", "y"]);
	});
});
