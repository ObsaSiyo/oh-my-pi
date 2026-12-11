import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendBotEvent,
	BotNameTaken,
	botJournalDir,
	openBotStore,
	RevisionConflict,
	readBotEvents,
	setBotsRoot,
} from "../../src/durable/store";

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bots-"));
	setBotsRoot(root);
});
afterEach(() => {
	setBotsRoot(undefined);
	fs.rmSync(root, { recursive: true, force: true });
});

const mode = (p: string) => fs.statSync(p).mode & 0o777;

describe("bot store", () => {
	it("creates, lists, gets by id or name and removes", async () => {
		const store = openBotStore();
		const bot = await store.create({ name: "alpha", role: "do things", cwd: "/tmp/x" });
		expect(bot.id).toMatch(/^bot-[a-z0-9]+$/);
		expect(bot.state).toBe("idle");
		expect(bot.revision).toBe(1);
		expect((await store.get("alpha"))?.id).toBe(bot.id);
		expect((await store.get(bot.id))?.name).toBe("alpha");
		expect((await store.list()).map(b => b.name)).toEqual(["alpha"]);
		await store.remove(bot.id);
		expect(await store.get("alpha")).toBeUndefined();
		expect(await store.list()).toEqual([]);
	});

	it("enforces unique, well-formed names and role size", async () => {
		const store = openBotStore();
		await store.create({ name: "alpha", role: "r", cwd: "/tmp" });
		await expect(store.create({ name: "alpha", role: "r", cwd: "/tmp" })).rejects.toBeInstanceOf(BotNameTaken);
		await expect(store.create({ name: "Bad Name", role: "r", cwd: "/tmp" })).rejects.toThrow(/name/);
		await expect(store.create({ name: "big", role: "x".repeat(8193), cwd: "/tmp" })).rejects.toThrow(/8 KiB/);
	});

	it("rejects stale revisions and bumps on update", async () => {
		const store = openBotStore();
		const bot = await store.create({ name: "alpha", role: "r", cwd: "/tmp" });
		const next = await store.update(bot.id, { state: "running" }, 1);
		expect(next.revision).toBe(2);
		expect(next.state).toBe("running");
		await expect(store.update(bot.id, { state: "idle" }, 1)).rejects.toBeInstanceOf(RevisionConflict);
		const other = await store.create({ name: "beta", role: "r", cwd: "/tmp" });
		await expect(store.update(other.id, { name: "alpha" }, 1)).rejects.toBeInstanceOf(BotNameTaken);
		expect((await store.update(other.id, { name: "gamma" }, 1)).name).toBe("gamma");
	});

	it("writes the directory 0700 and files 0600", async () => {
		const store = openBotStore();
		const bot = await store.create({ name: "alpha", role: "r", cwd: "/tmp" });
		const p = store.paths(bot.id);
		expect(mode(p.dir)).toBe(0o700);
		expect(mode(p.record)).toBe(0o600);
		await appendBotEvent(bot.id, "run_start", {});
		expect(mode(path.join(botJournalDir(), `${bot.id}.jsonl`))).toBe(0o600);
	});
});

describe("bot journal", () => {
	it("redacts secrets", async () => {
		const bot = await openBotStore().create({ name: "alpha", role: "r", cwd: "/tmp" });
		await appendBotEvent(bot.id, "run_end", { token: "abc", note: "ok" }, { now: () => 5 });
		const events = await readBotEvents(bot.id);
		expect(events).toEqual([
			{
				ts: 5,
				seq: 1,
				sessionId: bot.id,
				botId: bot.id,
				type: "run_end",
				data: { token: "[redacted]", note: "ok" },
			},
		]);
	});

	it("writes automation journal records tagged with the bot and no per-bot journal file", async () => {
		const bot = await openBotStore().create({ name: "alpha", role: "r", cwd: "/tmp" });
		await appendBotEvent(bot.id, "wake_due", { wakeId: "w1" }, { now: () => 7, sessionId: "sess-1" });
		await appendBotEvent(bot.id, "run_start", {}, { now: () => 8, sessionId: "sess-1" });
		const lines = fs
			.readFileSync(path.join(botJournalDir(), "sess-1.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(lines).toEqual([
			{ sequence: 1, at: 7, sessionId: "sess-1", type: "wake_due", ids: { botId: bot.id }, data: { wakeId: "w1" } },
			{ sequence: 2, at: 8, sessionId: "sess-1", type: "run_start", ids: { botId: bot.id }, data: {} },
		]);
		expect(fs.readdirSync(openBotStore().paths(bot.id).dir).filter(f => f.startsWith("journal"))).toEqual([]);
	});

	it("reads only the bot's events across sessions, including host events tagged with it", async () => {
		const store = openBotStore();
		const a = await store.create({ name: "alpha", role: "r", cwd: "/tmp" });
		const b = await store.create({ name: "beta", role: "r", cwd: "/tmp" });
		await appendBotEvent(a.id, "wake_due", {}, { now: () => 1 });
		await appendBotEvent(b.id, "wake_due", {}, { now: () => 2 });
		await appendBotEvent(a.id, "run_end", { result: "ok" }, { now: () => 3, sessionId: "host-sess" });
		expect((await readBotEvents(a.id)).map(e => [e.ts, e.type])).toEqual([
			[1, "wake_due"],
			[3, "run_end"],
		]);
	});

	it("rotates past the size cap keeping one generation", async () => {
		const bot = await openBotStore().create({ name: "alpha", role: "r", cwd: "/tmp" });
		const opts = { maxBytes: 300 };
		for (let i = 0; i < 10; i++) await appendBotEvent(bot.id, "wake_due", { i, pad: "x".repeat(60) }, opts);
		const journal = path.join(botJournalDir(), `${bot.id}.jsonl`);
		expect(fs.readdirSync(botJournalDir()).sort()).toEqual([`${bot.id}.jsonl`, `${bot.id}.jsonl.1`]);
		expect(fs.statSync(journal).size).toBeLessThanOrEqual(300);
		const events = await readBotEvents(bot.id);
		expect(events.at(-1)?.data.i).toBe(9);
		expect(events.length).toBeLessThan(10);
		expect(events.map(e => e.data.i)).toEqual(events.map(e => e.data.i).sort((a, b) => Number(a) - Number(b)));
	});
});
