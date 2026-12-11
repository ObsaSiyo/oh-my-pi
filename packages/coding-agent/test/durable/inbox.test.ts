import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readEnvelope, writeEnvelope } from "../../src/budget/envelope-store";
import {
	awaitDecision,
	decide,
	getInboxItem,
	openInboxItem,
	pauseForBudget,
	pending,
	setInboxPolicy,
} from "../../src/durable/inbox";
import { openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";

let tmp: string;
let botsDir: string;
let budgetDir: string;
let botId: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-inbox-"));
	botsDir = path.join(tmp, "bots");
	budgetDir = path.join(tmp, "budgets");
	setBotsRoot(botsDir);
	const bot = await openBotStore().create({ name: "alpha", role: "r", cwd: tmp });
	botId = bot.id;
});

afterEach(async () => {
	setInboxPolicy(undefined);
	setBotsRoot(undefined);
	await fs.rm(tmp, { recursive: true, force: true });
});

describe("durable inbox", () => {
	it("persists items across a restart (fresh reads from disk)", async () => {
		const item = await openInboxItem(botId, { kind: "tool", title: "rm", effect: "rm -rf x", ttlMs: 60_000 });
		expect(item.status).toBe("pending");
		// "restart": nothing in memory is consulted by these reads
		expect((await pending(botId)).map(i => i.id)).toEqual([item.id]);
		expect((await pending()).map(i => i.id)).toEqual([item.id]);
		const decided = await decide(item.id, true, "owner");
		expect(decided.status).toBe("approved");
		expect((await getInboxItem(item.id))?.status).toBe("approved");
		expect(await pending(botId)).toEqual([]);
		const types = (await readBotEvents(botId)).map(e => e.type);
		expect(types).toContain("approval_open");
		expect(types).toContain("approval_end");
	});

	it("bounds effect to 4000 chars", async () => {
		const item = await openInboxItem(botId, { kind: "tool", title: "t", effect: "x".repeat(5000), ttlMs: 1000 });
		expect(item.effect.length).toBeLessThanOrEqual(4000);
	});

	it("concurrent decide: first wins", async () => {
		const item = await openInboxItem(botId, { kind: "tool", title: "t", effect: "e", ttlMs: 60_000 });
		const [a, b] = await Promise.all([decide(item.id, true, "alice"), decide(item.id, false, "bob")]);
		expect(a.status).toBe(b.status);
		expect(a.decidedBy).toBe(b.decidedBy);
		const ends = (await readBotEvents(botId)).filter(e => e.type === "approval_end");
		expect(ends).toHaveLength(1);
	});

	it("timeout: the expiry timer records timeout (denied) once", async () => {
		let t = 1_000_000;
		const scheduled = Promise.withResolvers<{ fn: () => void; ms: number }>();
		const opts = {
			now: () => t,
			schedule: (fn: () => void, ms: number) => {
				scheduled.resolve({ fn, ms });
				return () => {};
			},
		};
		const item = await openInboxItem(botId, { kind: "tool", title: "t", effect: "e", ttlMs: 5_000 }, opts);
		// Start waiting while the item is still valid: the wait must arm the expiry timer.
		const waiting = awaitDecision(item.id, undefined, opts);
		const timer = await scheduled.promise;
		expect(timer.ms).toBe(5_000);
		expect((await getInboxItem(item.id, opts))?.status).toBe("pending");
		t += 5_000;
		timer.fn();
		const result = await waiting;
		expect(result).toMatchObject({ status: "timeout", approved: false });
		expect((await getInboxItem(item.id, opts))?.status).toBe("timeout");
		// late decide does not override the recorded timeout
		expect((await decide(item.id, true, "owner", opts)).status).toBe("timeout");
		const ends = (await readBotEvents(botId)).filter(e => e.type === "approval_end");
		expect(ends).toHaveLength(1);
		expect(ends[0]?.data).toMatchObject({ status: "timeout" });
	});

	it("awaitDecision resolves on decide and rejects on abort", async () => {
		const item = await openInboxItem(botId, { kind: "tool", title: "t", effect: "e", ttlMs: 60_000 });
		const waiting = awaitDecision(item.id);
		await decide(item.id, false, "owner");
		expect(await waiting).toMatchObject({ status: "denied", approved: false });

		const other = await openInboxItem(botId, { kind: "tool", title: "t", effect: "e", ttlMs: 60_000 });
		const ac = new AbortController();
		const aborted = awaitDecision(other.id, ac.signal);
		ac.abort();
		await expect(aborted).rejects.toThrow();
		expect((await getInboxItem(other.id))?.status).toBe("pending");
	});

	it("an automation_request policy can decide before the owner", async () => {
		const seen: string[] = [];
		setInboxPolicy(async ev => {
			seen.push(`${ev.op}:${ev.effect}`);
			return { decision: "deny", reason: "nope" };
		});
		const item = await openInboxItem(botId, { kind: "tool", title: "t", effect: "push", ttlMs: 60_000 });
		expect(seen).toEqual(["tool:push"]);
		expect(item).toMatchObject({ status: "denied", decidedBy: "policy" });

		setInboxPolicy(async () => ({ decision: "ask" }));
		expect((await openInboxItem(botId, { kind: "tool", title: "t", effect: "e", ttlMs: 1000 })).status).toBe(
			"pending",
		);
	});
});

describe("budget pause", () => {
	it("pauses the bot, opens a budget item; approve raises the envelope and resumes", async () => {
		const store = openBotStore();
		const bot = await store.get(botId);
		await store.update(botId, { workflowId: "wf-1", state: "running" }, bot!.revision);
		await writeEnvelope(
			{
				workflowId: "wf-1",
				owner: "me",
				scope: "workflow",
				unit: "usd",
				horizon: { start: new Date().toISOString() },
				ceiling: 1,
				revision: 1,
				allowedEffects: [],
				approvedAt: new Date().toISOString(),
				approvedBy: "x",
				status: "exhausted",
			},
			budgetDir,
		);
		const item = await pauseForBudget(botId, { reason: "budget_exhausted", raiseTo: 5 }, { budgetDir });
		expect(item.kind).toBe("budget");
		expect((await store.get(botId))?.state).toBe("paused");
		expect((await readBotEvents(botId)).some(e => e.type === "budget_pause")).toBe(true);

		await decide(item.id, true, "owner", { budgetDir });
		const env = await readEnvelope("wf-1", budgetDir);
		expect(env.state === "known" && env.envelope.ceiling).toBe(5);
		expect(env.state === "known" && env.envelope.status).toBe("active");
		expect((await store.get(botId))?.state).toBe("idle");
	});

	it("denying a budget item leaves the bot paused and the envelope unchanged", async () => {
		const store = openBotStore();
		const bot = await store.get(botId);
		await store.update(botId, { workflowId: "wf-2", state: "running" }, bot!.revision);
		const item = await pauseForBudget(botId, { reason: "cost cap", raiseTo: 5 }, { budgetDir });
		await decide(item.id, false, "owner", { budgetDir });
		expect((await store.get(botId))?.state).toBe("paused");
		expect((await readEnvelope("wf-2", budgetDir)).state).toBe("unknown");
	});
});
