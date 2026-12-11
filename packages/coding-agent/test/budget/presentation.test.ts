import { describe, expect, it } from "bun:test";
import { ObservationJournal } from "@oh-my-pi/pi-coding-agent/automation/observation";
import { ApprovalRegistry } from "@oh-my-pi/pi-coding-agent/automation/observe-control";
import { runBudgetCommand } from "@oh-my-pi/pi-coding-agent/budget/budget-command";
import { budgetsDir, type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { BudgetLedger, type LedgerEntry } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import { costLedgerDir } from "@oh-my-pi/pi-coding-agent/budget/operation";
import {
	type BudgetSnapshot,
	type SessionCostSnapshot,
	formatBudgetSegment,
	type SnapshotSessionManager,
	sessionBudgetSnapshot,
} from "@oh-my-pi/pi-coding-agent/budget/visibility";

const T0 = Date.parse("2026-12-11T10:00:00.000Z");
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

function envelope(workflowId: string, ceiling: number): WorkflowEnvelope {
	return {
		workflowId,
		owner: "owner",
		scope: "workflow",
		unit: "usd",
		horizon: { start: at(-60_000) },
		ceiling,
		revision: 1,
		allowedEffects: [],
		approvedAt: at(-60_000),
		approvedBy: "owner",
		status: "active",
	};
}

/** A main turn, its subagent and a compaction side request, all settled after `T0`. */
async function writeOperations(ledger: BudgetLedger, sessionId: string): Promise<void> {
	const ops: Array<[string, LedgerEntry["kind"], number, Partial<LedgerEntry>]> = [
		["op-main", "reserve", 1, { channel: "main", sessionId }],
		["op-child", "reserve", 1, { channel: "subagent", sessionId: "child", parentOperationId: "op-main" }],
		["op-compact", "reserve", 1, { channel: "side:compaction", sessionId }],
	];
	for (const [operationId, , amount, tag] of ops) {
		await ledger.append({ kind: "reserve", operationId, amount, at: at(1000), revision: 1, ...tag } as LedgerEntry);
	}
	await ledger.append({
		kind: "settle",
		operationId: "op-main",
		amount: 0.5,
		provenance: "catalog-estimate",
		at: at(2000),
		overrun: 0,
	});
	await ledger.append({
		kind: "settle",
		operationId: "op-child",
		amount: 0.25,
		provenance: "provider-measured",
		at: at(2000),
		overrun: 0,
	});
	await ledger.append({
		kind: "settle",
		operationId: "op-compact",
		amount: 0.125,
		provenance: "catalog-estimate",
		at: at(2000),
		overrun: 0,
	});
}

type TestManager = SnapshotSessionManager & { linkWorkflow(id: string): void };

/** A session whose first two assistant messages predate its first ledger row. */
function manager(sessionId: string, workflowId: string | undefined): TestManager {
	const message = (offset: number) => ({ type: "message", message: { role: "assistant", timestamp: T0 + offset } });
	return {
		getWorkflowId: () => workflowId,
		getSessionId: () => sessionId,
		getEntries: () => [message(-5000), message(-4000), message(3000)],
		linkWorkflow: () => {},
	};
}

async function showText(m: TestManager): Promise<string> {
	let shown = "";
	await runBudgetCommand(
		{
			approvals: new ApprovalRegistry(new ObservationJournal("s1", { dir: null })),
			sessionManager: m as never,
			confirm: async () => false,
			showStatus: text => {
				shown = text;
			},
			showError: text => {
				throw new Error(text);
			},
		},
		"show",
	);
	return shown;
}

function expectChannelsSumToAggregate(snapshot: BudgetSnapshot | SessionCostSnapshot): void {
	const byChannel = Object.values(snapshot.byChannel).reduce((sum, n) => sum + (n ?? 0), 0);
	expect(byChannel).toBe(snapshot.spent);
	expect(snapshot.spent).toBe(snapshot.measured + snapshot.estimated);
	const perOperation = snapshot.operations.reduce((sum, op) => sum + (op.amount ?? 0), 0);
	expect(perOperation).toBe(snapshot.spent);
}

describe("cost presentation", () => {
	it("never shows a precise remaining amount when earlier charges are missing, on every surface", async () => {
		const workflowId = "wf-presentation-gap";
		const sessionId = "sess-presentation-gap";
		await writeEnvelope(envelope(workflowId, 5), budgetsDir());
		await writeOperations(new BudgetLedger(workflowId), sessionId);
		const m = manager(sessionId, workflowId);

		// RPC `get_budget` returns this snapshot as its data.
		const rpc = JSON.parse(JSON.stringify(await sessionBudgetSnapshot(m))) as BudgetSnapshot;
		expect(rpc.historicalGap).toBe(2);
		expect(rpc.remainingUncertain).toBe(true);
		expect(rpc.warnings).toContain("historical_gap");
		expect(rpc.provenance).toBe("unknown");
		expect(rpc.byChannel).toEqual({ main: 0.5, subagent: 0.25, "side:compaction": 0.125 });
		expect(rpc.provenanceCounts).toEqual({ measured: 1, estimated: 2, unknown: 0 });
		expect(rpc.operations.find(op => op.operationId === "op-child")?.parentOperationId).toBe("op-main");
		expectChannelsSumToAggregate(rpc);

		const show = await showText(m);
		expect(show).toContain("remaining unknown");
		expect(show).toContain("historical gap: 2");
		expect(show).not.toMatch(/remaining \d/);

		const segment = formatBudgetSegment(rpc);
		expect(segment).toBe("budget $0.88?/$5.00 · frugal");
	});

	it("shows a precise remaining amount once every charge is recorded", async () => {
		const workflowId = "wf-presentation-complete";
		const sessionId = "sess-presentation-complete";
		await writeEnvelope(envelope(workflowId, 5), budgetsDir());
		await writeOperations(new BudgetLedger(workflowId), sessionId);
		const m = manager(sessionId, workflowId);
		m.getEntries = () => [{ type: "message", message: { role: "assistant", timestamp: T0 + 3000 } }];

		const snapshot = await sessionBudgetSnapshot(m);
		expect(snapshot?.remaining).toBe(5 - 0.875);
		expect(snapshot?.warnings).toEqual([]);
		expect(formatBudgetSegment(snapshot!)).toBe("budget $0.88/$5.00 · frugal");
	});

	it("reports an unlinked session's cost ledger with no ceiling and an unknown remaining amount", async () => {
		const sessionId = "sess-presentation-unlinked";
		await writeOperations(new BudgetLedger(sessionId, costLedgerDir()), sessionId);
		const m = manager(sessionId, undefined);

		const snapshot = await sessionBudgetSnapshot(m);
		expect(snapshot?.source).toBe("session");
		expect(snapshot?.ceiling).toBeNull();
		expect(snapshot?.remaining).toBeNull();
		expect(snapshot?.historicalGap).toBe(2);
		expectChannelsSumToAggregate(snapshot!);
		expect(formatBudgetSegment(snapshot!)).toBe("cost $0.88?");
		expect(await showText(m)).toContain(`Session cost ${sessionId}: active`);
	});

	it("has no snapshot for an unlinked session with no recorded cost", async () => {
		expect(await sessionBudgetSnapshot(manager("sess-presentation-empty", undefined))).toBeNull();
	});
});
