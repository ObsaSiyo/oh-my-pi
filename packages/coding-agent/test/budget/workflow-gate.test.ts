import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { WORKFLOW_ENVELOPE_GATE, WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostCapError, CostGate, measuredUsage, sendThroughGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const WORKFLOW = "wf-test";
let dir: string;

function envelope(ceiling: number): WorkflowEnvelope {
	return {
		workflowId: WORKFLOW,
		owner: "owner",
		scope: "workflow",
		unit: "usd",
		horizon: { start: new Date().toISOString() },
		ceiling,
		revision: 1,
		allowedEffects: [],
		approvedAt: new Date().toISOString(),
		approvedBy: "owner",
		status: "active",
	};
}

function gate(options: { linked?: boolean; headroom?: number } = {}): WorkflowGate {
	const inner = new CostGate(Settings.isolated(), 0, () => {});
	return new WorkflowGate(inner, {
		workflowId: () => (options.linked === false ? undefined : WORKFLOW),
		dir,
		headroom: options.headroom ?? 0,
	});
}

function model(cost: Model["cost"]): Model {
	return { id: "m", provider: "p", api: "openai-completions", maxTokens: 1000, cost } as unknown as Model;
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-gate-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("WorkflowGate", () => {
	it("admits only one of two concurrent reservations for the last remaining amount", async () => {
		await writeEnvelope(envelope(1), dir);
		await new BudgetLedger(WORKFLOW, dir).append({
			kind: "reserve",
			operationId: "earlier",
			amount: 0.4,
			at: new Date().toISOString(),
			revision: 1,
		});
		// Separate gate instances (parent and child) share the per-workflow admission lock.
		const [a, b] = await Promise.all([gate().reserve("a", { usd: 0.5 }), gate().reserve("b", { usd: 0.5 })]);
		expect([a.admitted, b.admitted].filter(Boolean)).toHaveLength(1);
		const balance = await new BudgetLedger(WORKFLOW, dir).balance(1);
		expect(balance.reserved).toBeCloseTo(0.9);
		expect(balance.remaining).toBeCloseTo(0.1);
	});

	it("refuses an unknown model price under the hard policy, naming the gate", async () => {
		await writeEnvelope(envelope(10), dir);
		const unpriced = model({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		const error = await gate()
			.admitRequest(unpriced, { messages: [] })
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		if (!(error instanceof CostCapError)) throw new Error("expected a CostCapError refusal");
		expect(error.refusal.gate).toBe(WORKFLOW_ENVELOPE_GATE);
		expect(error.message).toContain(WORKFLOW_ENVELOPE_GATE);
		expect(await new BudgetLedger(WORKFLOW, dir).entries()).toHaveLength(0);
	});

	it("keeps the headroom share out of ordinary admission", async () => {
		await writeEnvelope(envelope(1), dir);
		const g = gate({ headroom: 0.1 });
		expect((await g.reserve("big", { usd: 0.95 })).admitted).toBe(false);
		expect((await g.reserve("fits", { usd: 0.9 })).admitted).toBe(true);
	});

	it("settles a reservation with provider-measured usage and records the overrun unclipped", async () => {
		await writeEnvelope(envelope(10), dir);
		const g = gate();
		expect((await g.reserve("op", { usd: 1 })).admitted).toBe(true);
		await g.settle(WORKFLOW, "op", { usd: 3, tokens: 10 });
		const settled = (await new BudgetLedger(WORKFLOW, dir).entries()).filter(e => e.kind === "settle");
		expect(settled).toEqual([expect.objectContaining({ amount: 3, provenance: "provider-measured", overrun: 2 })]);
	});

	it("refuses a direct-admit request once the envelope is used up, without sending it", async () => {
		await writeEnvelope(envelope(1), dir);
		await new BudgetLedger(WORKFLOW, dir).append({
			kind: "reserve",
			operationId: "earlier",
			amount: 1,
			at: new Date().toISOString(),
			revision: 1,
		});
		const priced = model({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
		let sent = false;
		const error = await sendThroughGate(
			gate(),
			{ model: priced, context: { messages: [] }, options: { maxTokens: 10 } },
			async () => {
				sent = true;
				return { usage: { cost: { total: 0 }, totalTokens: 0 } } as never;
			},
			measuredUsage,
		).then(
			() => undefined,
			(e: unknown) => e,
		);
		if (!(error instanceof CostCapError)) throw new Error("expected a CostCapError refusal");
		expect(error.refusal.gate).toBe(WORKFLOW_ENVELOPE_GATE);
		expect(sent).toBe(false);
	});

	it("without a workflow link admits without touching the ledger", async () => {
		const g = gate({ linked: false });
		expect(await g.reserve("x", {})).toEqual({ admitted: true, linked: false });
		expect(await g.admitRequest(model({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), { messages: [] })).toBe(
			undefined,
		);
	});
});
