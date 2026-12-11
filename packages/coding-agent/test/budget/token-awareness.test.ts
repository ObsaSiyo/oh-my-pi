import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import {
	decideTokenAdmission,
	estimateRequestTokens,
	sessionTokenDecision,
	sessionTokenUsage,
	tokenUsageOf,
} from "@oh-my-pi/pi-coding-agent/budget/token-awareness";
import { WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate, measuredUsage } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const WORKFLOW = "wf-tokens";
let dir: string;

function envelope(ceiling: number): WorkflowEnvelope {
	const now = new Date().toISOString();
	return {
		workflowId: WORKFLOW,
		owner: "owner",
		scope: "workflow",
		unit: "tokens",
		horizon: { start: now },
		ceiling,
		revision: 1,
		allowedEffects: [],
		approvedAt: now,
		approvedBy: "owner",
		status: "active",
	};
}

function gate(): WorkflowGate {
	return new WorkflowGate(new CostGate(Settings.isolated(), 0, () => {}), {
		workflowId: () => WORKFLOW,
		dir,
		headroom: 0,
	});
}

function message(usage: Partial<AssistantMessage["usage"]>): AssistantMessage {
	return {
		role: "assistant",
		stopReason: "stop",
		usage: { input: 10, output: 20, cacheRead: 5, cacheWrite: 2, totalTokens: 37, cost: { total: 0.01 }, ...usage },
	} as unknown as AssistantMessage;
}

const known = { known: false } as const;
const sessionManager = { getWorkflowId: () => WORKFLOW, getSessionId: () => "s1" };

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "token-awareness-"));
	await writeEnvelope(envelope(100), dir);
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("reported token usage", () => {
	it("keeps reasoning and cache tokens, and lists a field the provider never reported as unknown", async () => {
		const g = gate();
		await g.reserve("a", { tokens: 40 });
		await g.settle(WORKFLOW, "a", measuredUsage(message({ reasoningTokens: 7 })), known);
		await g.reserve("b", { tokens: 40 });
		await g.settle(WORKFLOW, "b", measuredUsage(message({})), known);
		const usage = await sessionTokenUsage(sessionManager, { budgets: dir });
		expect(usage.totals).toEqual({ input: 20, output: 40, reasoning: 7, cacheRead: 10, cacheWrite: 4 });
		expect(usage.unknownFields).toEqual(["reasoning"]);
		expect(usage.billable).toBe(64);
	});

	it("counts a settle with no token report as an unknown operation, not zero tokens", async () => {
		const g = gate();
		await g.reserve("a", { tokens: 40 });
		await g.settle(WORKFLOW, "a", undefined, known);
		const usage = await sessionTokenUsage(sessionManager, { budgets: dir });
		expect(usage).toMatchObject({ measuredOps: 0, unknownOps: 1, provenance: "unknown" });
	});

	it("ignores a duplicate settle receipt and keeps usage across a restart", async () => {
		const g = gate();
		await g.reserve("a", { tokens: 40 });
		const usage = measuredUsage(message({}));
		await g.settle(WORKFLOW, "a", usage, known);
		await expect(g.settle(WORKFLOW, "a", usage, known)).rejects.toThrow("already settled");
		const entries = await new BudgetLedger(WORKFLOW, dir).entries();
		expect(tokenUsageOf(entries, "workflow", WORKFLOW).totals.input).toBe(10);
		const resumed = await sessionTokenUsage(sessionManager, { budgets: dir });
		expect(resumed.totals.input).toBe(10);
	});

	it("shares one token envelope between concurrent children", async () => {
		const g = gate();
		expect((await g.reserve("child-1", { tokens: 60 })).admitted).toBe(true);
		expect((await g.reserve("child-2", { tokens: 60 })).admitted).toBe(false);
	});
});

describe("preflight estimate", () => {
	it("flags images and opaque replay data instead of claiming an exact text count", () => {
		const text = estimateRequestTokens({ modelId: "m", text: ["abcdefgh"], maxOutput: 100 });
		expect(text).toMatchObject({ input: 2, total: 102, exact: false, uncertainty: ["no-tokenizer"] });
		const rich = estimateRequestTokens({ modelId: "m", text: ["abcdefgh"], images: 1, opaque: true, maxOutput: 100 });
		expect(rich.uncertainty).toEqual(["no-tokenizer", "images", "opaque-replay"]);
		expect(rich.input).toBeGreaterThan(text.input);
	});

	it("recalculates the output allowance when the model changes", () => {
		const a = estimateRequestTokens({ modelId: "small", text: ["x".repeat(400)], maxOutput: 50 });
		const b = estimateRequestTokens({ modelId: "large", text: ["x".repeat(400)], maxOutput: 500 });
		expect([a.total, b.total]).toEqual([150, 600]);
	});
});

describe("admission decision", () => {
	it("blocks a request that exceeds the remaining token envelope and allows one that fits", async () => {
		const g = gate();
		await g.reserve("a", { tokens: 70 });
		await g.settle(WORKFLOW, "a", { usd: 0, tokens: 70 }, known);
		const blocked = await sessionTokenDecision(sessionManager, 50, dir);
		expect(blocked).toMatchObject({ decision: "blocked", remaining: 30 });
		expect((await sessionTokenDecision(sessionManager, 30, dir)).decision).toBe("allowed");
	});

	it("is advisory without a hard policy and allows when no token envelope applies", () => {
		const estimate = estimateRequestTokens({ modelId: "m", text: ["x".repeat(400)], maxOutput: 0 });
		expect(decideTokenAdmission({ estimate, unit: "tokens", remaining: 10, hard: false }).decision).toBe("allowed");
		expect(decideTokenAdmission({ estimate, unit: "usd", remaining: 10, hard: true }).decision).toBe("allowed");
	});
});
