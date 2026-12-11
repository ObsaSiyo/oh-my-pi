import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { priceIdentity } from "@oh-my-pi/pi-coding-agent/budget/price-identity";
import {
	budgetSnapshot,
	COST_EXCLUSIONS,
	describeBudgetSnapshot,
} from "@oh-my-pi/pi-coding-agent/budget/visibility";
import { WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate, measuredUsage } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const WORKFLOW = "wf-reconcile";
let dir: string;

function envelope(ceiling: number, status: WorkflowEnvelope["status"] = "active"): WorkflowEnvelope {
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
		status,
	};
}

function gate(): WorkflowGate {
	return new WorkflowGate(new CostGate(Settings.isolated(), 0, () => {}), {
		workflowId: () => WORKFLOW,
		dir,
		headroom: 0,
	});
}

const price = priceIdentity({
	id: "m",
	provider: "p",
	api: "openai-completions",
	maxTokens: 1000,
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model);

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-reconcile-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("reconciling late and partial settlements", () => {
	it("counts a settlement arriving after the stop, overrun included, and keeps the status stopped", async () => {
		await writeEnvelope(envelope(1), dir);
		const g = gate();
		expect((await g.reserve("op", { usd: 0.5 })).admitted).toBe(true);
		await writeEnvelope({ ...envelope(1, "exhausted"), revision: 2 }, dir);

		await g.settle(WORKFLOW, "op", { usd: 1.5, tokens: 10 }, price);

		const snapshot = await budgetSnapshot(WORKFLOW, dir);
		expect(snapshot.status).toBe("stopped");
		expect(snapshot.estimated).toBe(1.5);
		expect(snapshot.overrun).toBe(1);
		expect(snapshot.reserved).toBe(0);
	});

	it("settles an aborted stream with its reported usage, labeled partial", async () => {
		await writeEnvelope(envelope(10), dir);
		const g = gate();
		await g.reserve("op", { usd: 1 });
		const aborted = {
			role: "assistant",
			stopReason: "aborted",
			usage: { cost: { total: 0.25 }, totalTokens: 40 },
		} as unknown as AssistantMessage;

		await g.settle(WORKFLOW, "op", measuredUsage(aborted), price);

		const [settled] = (await new BudgetLedger(WORKFLOW, dir).entries()).filter(e => e.kind === "settle");
		expect(settled).toEqual(expect.objectContaining({ amount: 0.25, provenance: "catalog-estimate", partial: true }));
		const snapshot = await budgetSnapshot(WORKFLOW, dir);
		expect(snapshot.estimated).toBe(0.25);
		expect(snapshot.partial).toBe(1);
	});

	it("does not label a completed stream partial", () => {
		const done = { stopReason: "stop", usage: { cost: { total: 1 }, totalTokens: 5 } } as unknown as AssistantMessage;
		expect(measuredUsage(done).partial).toBeUndefined();
	});

	it("attaches the fixed exclusions to every report", async () => {
		await writeEnvelope(envelope(10), dir);
		const snapshot = await budgetSnapshot(WORKFLOW, dir);
		expect(snapshot.exclusions).toEqual([...COST_EXCLUSIONS]);
		expect(COST_EXCLUSIONS).toEqual(["external-commands", "unmetered-providers", "charges-outside-omp"]);
		const text = describeBudgetSnapshot(snapshot);
		for (const exclusion of COST_EXCLUSIONS) expect(text).toContain(exclusion);
		const missing = await budgetSnapshot("no-envelope", dir);
		expect(missing.exclusions).toEqual([...COST_EXCLUSIONS]);
	});
});
