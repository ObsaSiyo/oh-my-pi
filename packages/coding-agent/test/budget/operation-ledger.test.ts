import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { operationTotals, withOperationChannel } from "@oh-my-pi/pi-coding-agent/budget/operation";
import { WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { type BudgetEvent, onBudgetEvent } from "@oh-my-pi/pi-coding-agent/budget/events";
import { CostGate, guardStreamFn, sendThroughGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { useModeHarness } from "../helpers/tcodingagen19";

const ROOT = "root-session";
let dir: string;

function gate(): WorkflowGate {
	return new WorkflowGate(new CostGate(Settings.isolated(), 0, () => {}), {
		workflowId: () => undefined,
		rootSessionId: () => ROOT,
		dir,
		costDir: dir,
	});
}

const priced = {
	id: "m",
	provider: "p",
	api: "openai-completions",
	maxTokens: 1000,
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
} as unknown as Model;

const request = { model: priced, context: { messages: [] }, options: { maxTokens: 10 } };

/** A stream function whose every response costs `usd`. */
function stream(usd: number) {
	return async () => ({ result: async () => ({ usage: { cost: { total: usd }, totalTokens: 10 } }) }) as never;
}

async function send(fn: StreamFn): Promise<void> {
	await (await fn(priced, { messages: [] }, { maxTokens: 10 })).result();
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "operation-ledger-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("operation ledger", () => {
	it("counts a main turn, a subagent and a compaction side request exactly once in the root total", async () => {
		const g = gate();
		// (stream costs: main 1, subagent 2)
		const mainFn = guardStreamFn(
			stream(1),
			() => g,
			() => ({ sessionId: ROOT, channel: "main" }),
		);
		const childFn = guardStreamFn(
			stream(2),
			() => g,
			() => ({ sessionId: "child", channel: "subagent" }),
		);

		await (await mainFn(priced, { messages: [] }, { maxTokens: 10 })).result();
		await (await childFn(priced, { messages: [] }, { maxTokens: 10 })).result();
		const compaction = withOperationChannel("side:compaction", () =>
			mainFn(priced, { messages: [] }, { maxTokens: 10 }),
		);
		await (await compaction).result();
		await sendThroughGate(
			g,
			{ ...request, tag: { channel: "side:background" } },
			async () => 4,
			usd => ({ usd, tokens: 1 }),
		);
		await g.flush();

		const totals = operationTotals(await new BudgetLedger(ROOT, dir).entries());
		expect(totals.total).toBe(8);
		expect(totals.byChannel).toEqual({ main: 1, subagent: 2, "side:compaction": 1, "side:background": 4 });
		const child = totals.operations.filter(op => op.channel === "subagent");
		expect(child).toHaveLength(1);
		expect(child[0]?.sessionId).toBe("child");
		expect(totals.operations.find(op => op.channel === "side:compaction")?.sessionId).toBe(ROOT);
	});

	it("writes the cost ledger owner-only, in the BudgetLedger format", async () => {
		const g = gate();
		await sendThroughGate(
			g,
			{ ...request, tag: { channel: "main" } },
			async () => 1,
			usd => ({ usd, tokens: 1 }),
		);
		await g.flush();
		const stat = await fs.stat(path.join(dir, `${ROOT}.ledger.jsonl`));
		expect(stat.mode & 0o777).toBe(0o600);
		const [reserve, settle] = await new BudgetLedger(ROOT, dir).entries();
		expect(reserve).toMatchObject({ kind: "reserve", channel: "main", sessionId: ROOT });
		expect(settle).toMatchObject({
			kind: "settle",
			channel: "main",
			sessionId: ROOT,
			provenance: "catalog-estimate",
		});
	});

	it("keeps a resumed session's known entries and flags pre-ledger messages as a gap, not as charges", async () => {
		const before = Date.now() - 60_000;
		const g = gate();
		await sendThroughGate(
			g,
			{ ...request, tag: { channel: "main" } },
			async () => 1,
			usd => ({ usd, tokens: 1 }),
		);
		await g.flush();
		const resumed = gate();
		const after = Date.now() + 60_000;
		// Two assistant messages predate the ledger; one was recorded after it began.
		expect(await resumed.historicalGap(ROOT, [before, before + 1, after])).toBe(2);
		const totals = operationTotals(await new BudgetLedger(ROOT, dir).entries());
		expect(totals.total).toBe(1);
		expect(totals.operations).toHaveLength(1);
		// A session with no ledger rows at all: every assistant message is a gap.
		expect(await resumed.historicalGap("never-recorded", [before, after])).toBe(2);
	});

	it("parses legacy rows without attribution as untagged", async () => {
		const ledger = new BudgetLedger(ROOT, dir);
		await ledger.append({
			kind: "reserve",
			operationId: "old",
			amount: 1,
			at: new Date().toISOString(),
			revision: 1,
		});
		await ledger.append({
			kind: "settle",
			operationId: "old",
			amount: 0.5,
			provenance: "estimate",
			at: new Date().toISOString(),
			overrun: 0,
		});
		expect(operationTotals(await ledger.entries()).byChannel).toEqual({ untagged: 0.5 });
	});

	it("meters auto-compaction once under side:compaction without admission, even where admission refuses", async () => {
		// Linked to a workflow with no envelope: admission refuses every request as unknown.
		const g = new WorkflowGate(new CostGate(Settings.isolated(), 0, () => {}), {
			workflowId: () => "wf-unknown",
			rootSessionId: () => ROOT,
			dir,
			costDir: dir,
		});
		const refused = await send(guardStreamFn(stream(1), () => g)).then(
			() => false,
			() => true,
		);
		expect(refused).toBe(true);
		g.recordOperation(priced, { usd: 0.5, tokens: 10 }, { channel: "side:compaction", sessionId: ROOT });
		await g.flush();
		const totals = operationTotals(await new BudgetLedger("wf-unknown", dir).entries());
		expect(totals.operations).toHaveLength(1);
		expect(totals.operations[0]).toMatchObject({ channel: "side:compaction", sessionId: ROOT, state: "settled" });
		expect(totals.byChannel).toEqual({ "side:compaction": 0.5 });
	});

	it("tags retry turns `retry`, keeps a subagent under its spawning operation, and ignores side requests as parents", async () => {
		const g = gate();
		let parent: string | undefined;
		const mainFn = guardStreamFn(
			stream(1),
			() => g,
			() => ({ sessionId: ROOT, channel: "main" }),
			(operationId, tag) => {
				if (!tag.channel.startsWith("side:")) parent = operationId;
			},
		);
		await withOperationChannel("retry", () => send(mainFn));
		const spawning = parent;
		await withOperationChannel("side:compaction", () => send(mainFn));
		expect(parent).toBe(spawning);
		// A subagent spawned during the parent's retry turn inherits its scope but stays `subagent`.
		const childFn = guardStreamFn(
			stream(2),
			() => g,
			() => ({ sessionId: "child", channel: "subagent", parentOperationId: parent }),
		);
		await withOperationChannel("retry", () => send(childFn));
		await g.flush();
		const ops = operationTotals(await new BudgetLedger(ROOT, dir).entries()).operations;
		const retry = ops.find(op => op.channel === "retry");
		expect(retry?.operationId).toBe(spawning);
		expect(ops.find(op => op.channel === "subagent")).toMatchObject({
			sessionId: "child",
			parentOperationId: spawning,
		});
	});

	it("reports cost-ledger settles as budget_settle events naming the root session", async () => {
		const events: BudgetEvent[] = [];
		const off = onBudgetEvent(event => events.push(event));
		try {
			const g = gate();
			await sendThroughGate(
				g,
				{ ...request, tag: { channel: "main" } },
				async () => 1,
				usd => ({ usd, tokens: 1 }),
			);
			await g.flush();
		} finally {
			off();
		}
		expect(events).toEqual([expect.objectContaining({ kind: "budget_settle", sessionId: ROOT, amount: 1 })]);
	});
});

describe("automated turn channels", () => {
	const harness = useModeHarness();

	it("runs an admitted scheduled or loop prompt under its channel and any other prompt as the default", async () => {
		const { session } = harness;
		expect(await session.refuseAutomatedTurn("check progress", "Loop replay", "loop")).toBeUndefined();
		const loop = session.prompt("check progress").catch(() => {});
		expect(session.operationChannel).toBe("loop");
		await loop;
		await session.abort();
		expect(await session.refuseAutomatedTurn("nightly", "Scheduled prompt #1", "scheduled")).toBeUndefined();
		// A different prompt sent instead does not inherit the admitted turn's channel.
		const other = session.prompt("something else").catch(() => {});
		expect(session.operationChannel).toBeUndefined();
		await other;
	});
});
