import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import {
	requestReservation,
	WORKFLOW_ENVELOPE_GATE,
	WORKFLOW_OUTPUT_ALLOWANCE,
	WorkflowGate,
} from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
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

	it("reserves the prompt estimate plus a bounded output allowance, not the model's whole max output", async () => {
		await writeEnvelope(envelope(0.1), dir);
		// A Haiku-like card: 64k max output at $5/M would reserve $0.32 per request.
		const haiku = { ...model({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }), maxTokens: 64_000 };
		const context = { messages: [] };
		const admission = await gate().admitRequest(haiku, context);
		expect(admission).toBeDefined();
		const prompt = Math.ceil(JSON.stringify(context).length / 3);
		const [reserved] = await new BudgetLedger(WORKFLOW, dir).entries();
		expect(reserved).toMatchObject({
			kind: "reserve",
			amount: (prompt * 1.25 + WORKFLOW_OUTPUT_ALLOWANCE * 5) / 1_000_000,
		});
		// An explicit lower max output is the allowance.
		expect(requestReservation(haiku, context, { maxTokens: 100 }).usd).toBe((prompt * 1.25 + 100 * 5) / 1_000_000);
	});
});

describe("requestReservation", () => {
	it("estimates a live context holding cyclic objects without throwing", () => {
		const tool: Record<string, unknown> = { name: "t", description: "d", parameters: {} };
		tool.self = tool;
		const context = { messages: [], tools: [tool] } as never;
		const priced = model({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
		const reservation = requestReservation(priced, context);
		expect(reservation.tokens).toBeGreaterThan(1000);
		expect(reservation.usd).toBeGreaterThan(0);
	});

	it("counts only what is sent (system prompt, messages, tool name/description/parameters), not live objects a tool holds", () => {
		// A real session's tool objects reference the live session (megabytes when serialized); the provider
		// receives only each tool's name, description and parameter schema.
		const session = { transcript: "x".repeat(3_000_000) };
		const tool = { name: "read", description: "Read a file", parameters: { type: "object" }, session, execute() {} };
		const context = { systemPrompt: ["You are omp."], messages: [], tools: [tool] } as never;
		const priced = model({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		const sent = { systemPrompt: ["You are omp."], messages: [], tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }] };
		const prompt = Math.ceil(JSON.stringify(sent).length / 3);
		expect(requestReservation(priced, context, { maxTokens: 100 }).tokens).toBe(prompt + 100);
	});
});
