import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BudgetLedger } from "../../src/budget/ledger";
import { applyRetention, exportAudit, saveAudit } from "../../src/durable/audit";
import { decide, listInbox, openInboxItem } from "../../src/durable/inbox";
import { appendBotEvent, openBotStore, setBotsRoot } from "../../src/durable/store";

let tmp: string;
let budgetDir: string;
let botId: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audit-"));
	budgetDir = path.join(tmp, "budgets");
	setBotsRoot(path.join(tmp, "bots"));
	const store = openBotStore();
	const bot = await store.create({ name: "auditee", role: "r", cwd: tmp });
	await store.update(bot.id, { workflowId: "wf-a", sessionFile: path.join(tmp, "s.jsonl") }, bot.revision);
	botId = bot.id;
});

afterEach(async () => {
	setBotsRoot(undefined);
	await fs.rm(tmp, { recursive: true, force: true });
});

describe("audit export", () => {
	it("emits the linked trail in time order, redacted", async () => {
		let t = 1_000;
		const now = () => t;
		await appendBotEvent(botId, "wake_due", { wakeId: "w1", requestId: "r1" }, { now });
		t = 2_000;
		const item = await openInboxItem(
			botId,
			{ kind: "tool", title: "push", effect: "git push", ttlMs: 10_000 },
			{ now },
		);
		t = 3_000;
		await decide(item.id, true, "owner", { now });
		t = 4_000;
		await appendBotEvent(botId, "run_start", { requestId: "r1", apiKey: "sk-secret-value-1234567890" }, { now });
		const ledger = new BudgetLedger("wf-a", budgetDir);
		await ledger.append({
			kind: "reserve",
			operationId: "r1",
			amount: 0.5,
			at: new Date(5_000).toISOString(),
			revision: 1,
		});
		t = 6_000;
		await appendBotEvent(botId, "run_end", { requestId: "r1", sessionFile: path.join(tmp, "s.jsonl") }, { now });

		const lines = (await exportAudit("auditee", { budgetDir }))
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		const order = lines.filter(r => r.source !== "session").map(r => `${r.source}:${r.type}`);
		expect(order).toEqual([
			"journal:wake_due",
			"journal:approval_open",
			"inbox:inbox_approved",
			"journal:approval_end",
			"journal:run_start",
			"budget:spend_reserve",
			"journal:run_end",
		]);
		expect(lines.every(r => r.botId === botId)).toBe(true);
		expect(lines.some(r => r.source === "session" && r.data.path.endsWith("s.jsonl"))).toBe(true);
		const text = JSON.stringify(lines);
		expect(text).not.toContain("sk-secret-value");
	});

	it("retention prunes old exports and decided items but keeps pending ones", async () => {
		const old = await openInboxItem(botId, { kind: "tool", title: "a", effect: "a", ttlMs: 1 }, { now: () => 0 });
		await decide(old.id, false, "owner", { now: () => 0 });
		const live = await openInboxItem(botId, { kind: "tool", title: "b", effect: "b", ttlMs: 1e12 });
		const first = await saveAudit(botId, { budgetDir });
		await fs.utimes(first, new Date(0), new Date(0));
		const second = await saveAudit(botId, { budgetDir, retention: { maxAgeMs: 60_000, maxBytes: 1e9 } });
		expect(await Bun.file(first).exists()).toBe(false);
		expect(await Bun.file(second).exists()).toBe(true);
		expect((await listInbox(botId)).map(i => i.id)).toEqual([live.id]);
		await applyRetention(botId, { maxAgeMs: 1e15, maxBytes: 0 });
		expect(await Bun.file(second).exists()).toBe(false);
	});
});
