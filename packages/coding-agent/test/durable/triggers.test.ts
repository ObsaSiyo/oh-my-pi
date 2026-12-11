import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openRoutineStore, type RoutineStore } from "../../src/durable/routines";
import { fireMessage, fireWebhook, pollTriggers, resolveGitRef, webhookNames } from "../../src/durable/triggers";
import type { TriggerSpec } from "../../src/durable/types";
import { openWakeQueue } from "../../src/durable/wakes";

const BOT = "bot-a";
let root: string;
let work: string;
let routines: RoutineStore;
let n = 0;
const now = () => 1_000_000;

async function add(trigger: TriggerSpec) {
	n++;
	return routines.createRoutine(
		BOT,
		{ name: `t${n}`, schedule: { kind: "trigger", trigger }, prompt: "p" },
		`ok-${n}`,
	);
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "triggers-"));
	work = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-work-"));
	routines = openRoutineStore({ root, queue: openWakeQueue({ root, now }), now, isApproved: async () => true });
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(work, { recursive: true, force: true });
});

describe("triggers", () => {
	it("file change enqueues exactly one wake per change", async () => {
		const file = path.join(work, "watched.txt");
		fs.writeFileSync(file, "a");
		await add({ kind: "file", path: file });
		const ctx = { routines, now };
		expect(pollTriggers(ctx)).toEqual([]); // baseline
		fs.writeFileSync(file, "bb");
		const fired = pollTriggers(ctx);
		expect(fired).toHaveLength(1);
		expect(fired[0].source.kind).toBe("trigger");
		expect(pollTriggers(ctx)).toEqual([]);
		expect(routines.queue.list(BOT)).toHaveLength(1);
	});

	it("git push: ref change in a bare repo enqueues one wake; loose and packed refs", async () => {
		const repo = path.join(work, "repo.git");
		fs.mkdirSync(path.join(repo, "refs", "heads"), { recursive: true });
		fs.writeFileSync(path.join(repo, "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(path.join(repo, "packed-refs"), "# pack\naaaa refs/heads/main\n");
		expect(resolveGitRef(repo)).toBe("aaaa");
		await add({ kind: "git_push", repo, branch: "main" });
		const ctx = { routines, now };
		expect(pollTriggers(ctx)).toEqual([]);
		fs.writeFileSync(path.join(repo, "refs", "heads", "main"), "bbbb\n");
		expect(pollTriggers(ctx)).toHaveLength(1);
		expect(pollTriggers(ctx)).toHaveLength(0);
	});

	it("webhook: registered names, one wake per request id, unknown name", async () => {
		await add({ kind: "webhook", name: "deploy" });
		const ctx = { routines, now };
		expect(webhookNames(ctx)).toEqual([{ botId: BOT, name: "deploy" }]);
		const a = fireWebhook(ctx, BOT, "deploy", { requestId: "req-1", payload: { ok: true } })!;
		const b = fireWebhook(ctx, BOT, "deploy", { requestId: "req-1" })!;
		expect(b.id).toBe(a.id);
		expect(a.prompt).toContain('"ok": true');
		expect(fireWebhook(ctx, BOT, "nope")).toBeUndefined();
	});

	it("message: filters by sender, one wake per message id", async () => {
		await add({ kind: "message", from: "bot-b" });
		const ctx = { routines, now };
		expect(fireMessage(ctx, BOT, { id: "m1", from: "bot-c", text: "hi" })).toEqual([]);
		expect(fireMessage(ctx, BOT, { id: "m1", from: "bot-b", text: "hi" })).toHaveLength(1);
		fireMessage(ctx, BOT, { id: "m1", from: "bot-b", text: "hi" });
		expect(routines.queue.list(BOT)).toHaveLength(1);
	});

	it("paused trigger routines do not fire", async () => {
		const r = await add({ kind: "webhook", name: "x" });
		routines.pauseRoutine(r.id);
		expect(fireWebhook({ routines, now }, BOT, "x")).toBeUndefined();
	});
});
