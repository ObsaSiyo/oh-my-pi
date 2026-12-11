import { describe, expect, it } from "bun:test";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { costLedgerDir } from "@oh-my-pi/pi-coding-agent/budget/operation";
import { formatBudgetSegment, sessionBudgetSnapshot } from "@oh-my-pi/pi-coding-agent/budget/visibility";

// Spec resource-cost-awareness C6, item by item:
// - Side requests and children counted once: operation-ledger.test.ts
//   "counts a main turn, a subagent and a compaction side request exactly once in the root total"
//   and "meters auto-compaction once under side:compaction without admission, ...".
// - Missing price cannot pass as free: price-identity.test.ts "treats missing or all-zero prices as
//   unknown, never free" and "records unknown provenance and price for an unpriced settle, ...";
//   end to end on the presentation surfaces below.
// - Cached input follows model-specific prices: price-identity.test.ts
//   "prices cached input at each model's own cache rates".
// - Two concurrent requests overshoot the reactive cap, a third is not admitted: workflow-gate.test.ts
//   "lets two concurrent requests overshoot the reactive session cap but refuses a third new one".
// - Resume keeps known entries and flags the gap: operation-ledger.test.ts
//   "keeps a resumed session's known entries and flags pre-ledger messages as a gap, not as charges";
//   presentation.test.ts "never shows a precise remaining amount when earlier charges are missing, ...".
// - Late settlement updates the total, the task stays stopped: reconcile.test.ts
//   "counts a settlement arriving after the stop, overrun included, and keeps the status stopped".

const at = "2026-12-11T10:00:00.000Z";

describe("C6: a missing price cannot pass as free", () => {
	it("keeps an unpriced charge out of the spent amount and shows the total as uncertain", async () => {
		const sessionId = "sess-c6-unpriced";
		const ledger = new BudgetLedger(sessionId, costLedgerDir());
		for (const operationId of ["op-priced", "op-unpriced"]) {
			await ledger.append({ kind: "reserve", operationId, amount: 1, at, revision: 1, channel: "main", sessionId });
		}
		await ledger.append({
			kind: "settle",
			operationId: "op-priced",
			amount: 0.5,
			provenance: "catalog-estimate",
			at,
			overrun: 0,
		});
		await ledger.append({ kind: "settle", operationId: "op-unpriced", amount: 0, provenance: "unknown", at, overrun: 0 });

		const snapshot = await sessionBudgetSnapshot({
			getWorkflowId: () => undefined,
			getSessionId: () => sessionId,
			getEntries: () => [],
		});
		expect(snapshot?.spent).toBe(0.5);
		expect(snapshot?.unknown).toBe(1);
		expect(snapshot?.warnings).toContain("unknown_charges");
		expect(snapshot?.remaining).toBeNull();
		expect(formatBudgetSegment(snapshot!)).toBe("cost $0.50?");
	});
});
