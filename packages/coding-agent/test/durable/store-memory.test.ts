import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	deleteMemory,
	editMemory,
	listMemory,
	MAX_MEMORY_ENTRIES,
	memoryContext,
	writeMemory,
} from "../../src/durable/memory";
import { openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";

let root: string;
let botId: string;
let clock = 0;
const now = () => ++clock;
beforeEach(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bots-"));
	setBotsRoot(root);
	botId = (await openBotStore().create({ name: "alpha", role: "r", cwd: "/tmp" })).id;
});
afterEach(() => {
	setBotsRoot(undefined);
	fs.rmSync(root, { recursive: true, force: true });
});

describe("bot memory", () => {
	it("records source and time, replaces facts by key, and journals writes", async () => {
		const a = await writeMemory(
			botId,
			{ kind: "fact", key: "lang", text: "ts", source: { kind: "run", ref: "r1" } },
			{ now },
		);
		expect(a.createdAt).toBe(1);
		const b = await writeMemory(
			botId,
			{ kind: "fact", key: "lang", text: "rust", source: { kind: "owner" } },
			{ now },
		);
		expect(b.id).toBe(a.id);
		expect(b.createdAt).toBe(1);
		expect(b.updatedAt).toBe(2);
		await writeMemory(botId, { kind: "note", text: "remember x", source: { kind: "run", ref: "r2" } }, { now });
		const entries = await listMemory(botId);
		expect(entries.map(e => [e.kind, e.text, e.source.kind])).toEqual([
			["fact", "rust", "owner"],
			["note", "remember x", "run"],
		]);
		const writes = (await readBotEvents(botId)).filter(e => e.type === "memory_write");
		expect(writes.map(e => e.data.op)).toEqual(["add", "update", "add"]);
	});

	it("lets the owner edit and delete entries", async () => {
		const n = await writeMemory(botId, { kind: "note", text: "old", source: { kind: "run" } }, { now });
		const edited = await editMemory(botId, n.id, "new", { now });
		expect(edited.text).toBe("new");
		expect(edited.source).toEqual({ kind: "owner" });
		await deleteMemory(botId, n.id);
		expect(await listMemory(botId)).toEqual([]);
		await expect(deleteMemory(botId, n.id)).rejects.toThrow(/No memory entry/);
		expect((await readBotEvents(botId)).map(e => e.data.op)).toEqual(["add", "edit", "delete"]);
	});

	it("bounds entry size and count, evicting the oldest", async () => {
		await expect(
			writeMemory(botId, { kind: "note", text: "x".repeat(2001), source: { kind: "run" } }),
		).rejects.toThrow(/2000/);
		for (let i = 0; i < MAX_MEMORY_ENTRIES + 3; i++) {
			await writeMemory(botId, { kind: "note", text: `n${i}`, source: { kind: "run" } }, { now });
		}
		const entries = await listMemory(botId);
		expect(entries.length).toBe(MAX_MEMORY_ENTRIES);
		expect(entries[0].text).toBe("n3");
	});

	it("loads a bounded context block, newest first, with provenance", async () => {
		expect(await memoryContext(botId)).toBe("");
		for (let i = 0; i < 50; i++) {
			await writeMemory(
				botId,
				{ kind: "note", text: `note ${i} ${"y".repeat(40)}`, source: { kind: "run", ref: `r${i}` } },
				{ now },
			);
		}
		const block = await memoryContext(botId, { maxChars: 600 });
		expect(block.length).toBeLessThanOrEqual(600);
		expect(block).toContain("note 49");
		expect(block).not.toContain("note 0 ");
		expect(block).toContain("source run:r49");
		expect(block).toMatch(/older entries omitted/);
	});
});
