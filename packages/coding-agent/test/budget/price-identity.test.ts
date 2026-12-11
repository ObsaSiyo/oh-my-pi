import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { priceIdentity, priceTokens } from "@oh-my-pi/pi-coding-agent/budget/price-identity";
import { WorkflowGate } from "@oh-my-pi/pi-coding-agent/budget/workflow-gate";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";

const WORKFLOW = "wf-price";
let dir: string;

function model(id: string, cost: Partial<Model["cost"]>): Model {
	return { id, provider: "p", api: "openai-completions", maxTokens: 1000, cost } as unknown as Model;
}

function envelope(ceiling: number): WorkflowEnvelope {
	const now = new Date().toISOString();
	return {
		workflowId: WORKFLOW,
		owner: "owner",
		scope: "workflow",
		unit: "usd",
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

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "price-identity-"));
	await writeEnvelope(envelope(100), dir);
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("priceIdentity", () => {
	it("identifies a priced model's rates, currency and revision", () => {
		const id = priceIdentity(model("a", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }));
		expect(id).toMatchObject({
			known: true,
			provider: "p",
			modelId: "a",
			currency: "USD",
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 3.75,
		});
		if (!id.known) throw new Error("unreachable");
		expect(id.revision).toMatch(/^catalog:[0-9a-f]+$/);
		expect(Number.isNaN(Date.parse(id.at))).toBe(false);
	});

	it("treats missing or all-zero prices as unknown, never free", () => {
		expect(priceIdentity(model("z", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))).toEqual({ known: false });
		expect(priceIdentity(model("m", {}))).toEqual({ known: false });
		expect(priceTokens({ known: false }, { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
	});

	it("prices cached input at each model's own cache rates", () => {
		const tokens = { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 };
		const a = priceTokens(priceIdentity(model("a", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 })), tokens);
		const b = priceTokens(priceIdentity(model("b", { input: 3, output: 15, cacheRead: 1.5, cacheWrite: 6 })), tokens);
		expect(a).toBeCloseTo(4.05);
		expect(b).toBeCloseTo(7.5);
	});
});

describe("settle with price identity", () => {
	it("records unknown provenance and price for an unpriced settle, counted as unknown not spend", async () => {
		const g = gate();
		expect((await g.reserve("op", { usd: 1 })).admitted).toBe(true);
		await g.settle(WORKFLOW, "op", { usd: 0, tokens: 50 }, { known: false });
		const ledger = new BudgetLedger(WORKFLOW, dir);
		const [settled] = (await ledger.entries()).filter(e => e.kind === "settle");
		expect(settled).toMatchObject({ provenance: "unknown", price: "unknown" });
		const balance = await ledger.balance(100);
		expect(balance.unknownOps).toBe(1);
		expect(balance.estimated + balance.measured).toBe(0);
	});

	it("labels catalog-priced usage catalog-estimate and stamps the identity", async () => {
		const g = gate();
		const price = priceIdentity(model("a", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }));
		expect((await g.reserve("op", { usd: 1 })).admitted).toBe(true);
		await g.settle(WORKFLOW, "op", { usd: 0.5, tokens: 50 }, price);
		const ledger = new BudgetLedger(WORKFLOW, dir);
		const [settled] = (await ledger.entries()).filter(e => e.kind === "settle");
		expect(settled).toMatchObject({ provenance: "catalog-estimate", amount: 0.5, price });
		expect((await ledger.balance(100)).estimated).toBe(0.5);
	});

	it("never re-prices a written settle when the catalog changes", async () => {
		const m = model("a", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		const g = gate();
		expect((await g.reserve("op", { usd: 1 })).admitted).toBe(true);
		const before = priceIdentity(m);
		await g.settle(WORKFLOW, "op", { usd: 0.5, tokens: 50 }, before);
		m.cost.input = 30;
		const after = priceIdentity(m);
		if (!before.known || !after.known) throw new Error("unreachable");
		expect(after.revision).not.toBe(before.revision);
		const ledger = new BudgetLedger(WORKFLOW, dir);
		const [settled] = (await ledger.entries()).filter(e => e.kind === "settle");
		expect(settled).toMatchObject({ amount: 0.5, price: { revision: before.revision, input: 3 } });
		expect((await ledger.balance(100)).estimated).toBe(0.5);
	});

	it("still parses legacy estimate and provider-measured rows", async () => {
		const at = new Date().toISOString();
		const ledger = new BudgetLedger(WORKFLOW, dir);
		await ledger.append({ kind: "reserve", operationId: "x", amount: 1, at, revision: 1 });
		await ledger.append({ kind: "reserve", operationId: "y", amount: 1, at, revision: 1 });
		await ledger.append({ kind: "settle", operationId: "x", amount: 0.25, provenance: "estimate", at, overrun: 0 });
		await ledger.append({ kind: "settle", operationId: "y", amount: 0.5, provenance: "provider-measured", at, overrun: 0 });
		expect(await ledger.balance(10)).toMatchObject({ estimated: 0.25, measured: 0.5 });
	});
});
