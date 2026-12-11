import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BudgetLedger } from "../../src/budget/ledger";

let dir: string;
const at = "2026-12-11T00:00:00.000Z";

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "ledger-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("BudgetLedger", () => {
	it("records overrun without clipping the settled amount", async () => {
		const ledger = new BudgetLedger("wf", dir);
		await ledger.append({ kind: "reserve", operationId: "op1", amount: 2, at, revision: 1 });
		await ledger.append({ kind: "settle", operationId: "op1", amount: 5, provenance: "provider-measured", at, overrun: 3 });
		const b = await ledger.balance(4);
		expect(b).toMatchObject({ reserved: 0, measured: 5, overrun: 3, remaining: -1, openOperations: [] });
		expect((await fs.stat(path.join(dir, "wf.ledger.jsonl"))).mode & 0o777).toBe(0o600);
	});

	it("keeps an interrupted reservation reserved across restart", async () => {
		await new BudgetLedger("wf", dir).append({ kind: "reserve", operationId: "op1", amount: 3, at, revision: 1 });
		const restarted = new BudgetLedger("wf", dir);
		expect(await restarted.reconcileInterrupted()).toEqual(["op1"]);
		expect(await restarted.balance(10)).toMatchObject({ reserved: 3, remaining: 7 });
	});

	it("shares balance across instances on the same workflow", async () => {
		const a = new BudgetLedger("wf", dir);
		const b = new BudgetLedger("wf", dir);
		await a.append({ kind: "reserve", operationId: "x", amount: 1, at, revision: 1 });
		await b.append({ kind: "reserve", operationId: "y", amount: 2, at, revision: 1 });
		await b.append({ kind: "settle", operationId: "x", amount: 0.5, provenance: "estimate", at, overrun: 0 });
		await a.append({ kind: "release", operationId: "y", at });
		expect(await a.balance(10)).toEqual(await b.balance(10));
		expect(await a.balance(10)).toMatchObject({ reserved: 0, estimated: 0.5, remaining: 9.5 });
	});

	it("rejects release after settle", async () => {
		const ledger = new BudgetLedger("wf", dir);
		await ledger.append({ kind: "reserve", operationId: "op", amount: 1, at, revision: 1 });
		await ledger.append({ kind: "settle", operationId: "op", amount: 1, provenance: "unknown", at, overrun: 0 });
		await expect(ledger.append({ kind: "release", operationId: "op", at })).rejects.toThrow();
	});
});
