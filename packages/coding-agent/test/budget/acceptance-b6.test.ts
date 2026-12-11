import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import type { PriceIdentity } from "@oh-my-pi/pi-coding-agent/budget/price-identity";
import { budgetSnapshot, reportInterruptedOperations } from "@oh-my-pi/pi-coding-agent/budget/visibility";
import { WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

// B6 items not proven elsewhere; see docs/budgets.md for the mapping of the rest.
const PRICED: PriceIdentity = {
	known: true,
	provider: "p",
	modelId: "m",
	revision: "catalog:1",
	currency: "USD",
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	at: "2026-12-11T00:00:00.000Z",
};
const WORKFLOW = "wf-b6";
const at = "2026-12-11T00:00:00.000Z";
let dir: string;

function envelope(ceiling: number, horizon: WorkflowEnvelope["horizon"] = { start: at }): WorkflowEnvelope {
	return {
		workflowId: WORKFLOW,
		owner: "owner",
		scope: "workflow",
		unit: "usd",
		horizon,
		ceiling,
		revision: 1,
		allowedEffects: [],
		approvedAt: at,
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

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-b6-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("B6 acceptance", () => {
	it("refuses admission on a stale envelope without writing to the ledger", async () => {
		await writeEnvelope(envelope(10, { start: "2020-01-01T00:00:00Z", end: "2020-02-01T00:00:00Z" }), dir);
		expect((await gate().reserve("op", { usd: 0.1 })).admitted).toBe(false);
		expect(await new BudgetLedger(WORKFLOW, dir).entries()).toHaveLength(0);
	});

	it("shows an in-flight reservation and a settled overrun in the snapshot, stopped not completed", async () => {
		await writeEnvelope(envelope(4), dir);
		const g = gate();
		expect((await g.reserve("a", { usd: 1 })).admitted).toBe(true);
		expect((await g.reserve("b", { usd: 1 })).admitted).toBe(true);
		await g.settle(WORKFLOW, "a", { usd: 4, tokens: 10 }, PRICED);
		const snap = await budgetSnapshot(WORKFLOW, dir);
		expect(snap).toMatchObject({ reserved: 1, estimated: 4, remaining: -1, status: "stopped" });
	});

	it("keeps accounting across a resumed process: open reservations stay reserved and balance is unchanged", async () => {
		await writeEnvelope(envelope(10), dir);
		const g = gate();
		expect((await g.reserve("done", { usd: 2 })).admitted).toBe(true);
		await g.settle(WORKFLOW, "done", { usd: 3, tokens: 1 }, PRICED);
		expect((await g.reserve("open", { usd: 1 })).admitted).toBe(true);
		const before = await budgetSnapshot(WORKFLOW, dir);
		expect(await reportInterruptedOperations(WORKFLOW, dir)).toEqual(["open"]);
		expect(await budgetSnapshot(WORKFLOW, dir)).toEqual(before);
		expect(before).toMatchObject({ reserved: 1, estimated: 3, remaining: 6 });
		// A fresh gate (resumed session or replacement goal on the same workflow) sees the same balance.
		expect((await gate().reserve("next", { usd: 6.5 })).admitted).toBe(false);
	});
});
