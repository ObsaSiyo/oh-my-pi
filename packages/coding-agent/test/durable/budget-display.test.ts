import { describe, expect, it } from "bun:test";
import { describeBudgetSnapshot, type BudgetSnapshot } from "../../src/budget/visibility";
import { formatStatusRow, type StatusRow } from "../../src/durable/surfaces";

describe("budget display", () => {
	it("rounds float noise to cents in the bots column and budget-show", () => {
		const row = {
			name: "b",
			state: "idle",
			budget: { workflowId: "w", unit: "usd", ceiling: 10, remaining: 10 - 2.4804910000000002, status: "active" },
			usage: { cost: 2.48, total: 5 },
		} as unknown as StatusRow;
		expect(formatStatusRow(row)).toContain("budget: $2.48 / $10.00");
		const snap = {
			source: "workflow",
			workflowId: "w",
			unit: "usd",
			spent: 2.4804910000000002,
			reserved: 0,
			measured: 0,
			estimated: 0,
			unknown: 0,
			partial: 0,
			overrun: 0,
			provenance: "provider-measured",
			byChannel: {},
			operations: [],
			provenanceCounts: { measured: 0, estimated: 0, unknown: 0 },
			warnings: [],
			exclusions: [],
			ceiling: 10,
			remaining: 10 - 2.4804910000000002,
			status: "active",
		} as unknown as BudgetSnapshot;
		const text = describeBudgetSnapshot(snap);
		expect(text).toContain("$2.48 of $10.00 spent");
		expect(text).not.toContain("2.48049");
	});
});
