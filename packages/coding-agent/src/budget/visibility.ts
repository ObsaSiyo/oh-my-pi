/**
 * One read of a workflow budget for every surface (automation status, `get_budget` RPC, status
 * line, `/budget show`). Computed from the envelope and the ledger only; carries no owner,
 * approver or account identity.
 */
import type { Provenance } from "./ledger";
import { type BudgetScope, type BudgetUnit, budgetsDir, readEnvelope } from "./envelope-store";
import { emitBudgetEvent } from "./events";
import { BudgetLedger } from "./ledger";

/** `stopped`: admission ended on cost (never reported as `completed`). */
export type BudgetSnapshotStatus = "active" | "stopped" | "closed" | "unknown";

export interface BudgetSnapshot {
	workflowId: string;
	scope: BudgetScope | null;
	unit: BudgetUnit | null;
	period: { start: string; end?: string } | null;
	ceiling: number;
	reserved: number;
	measured: number;
	estimated: number;
	/** Operations settled without a measured or estimated amount. */
	unknown: number;
	remaining: number;
	provenance: Provenance;
	status: BudgetSnapshotStatus;
	stopReason?: string;
	/** Spending policy (B8); frugal unless the envelope says standard. */
	policy?: "frugal" | "standard";
	maxLiveCalls?: number;
	maxSubagents?: number;
}

export async function budgetSnapshot(workflowId: string, dir: string = budgetsDir()): Promise<BudgetSnapshot> {
	const read = await readEnvelope(workflowId, dir);
	const envelope = read.state === "known" ? read.envelope : undefined;
	const balance = await new BudgetLedger(workflowId, dir).balance(envelope?.ceiling ?? 0);
	const provenance: Provenance =
		balance.unknownOps > 0 ? "unknown" : balance.estimated > 0 ? "estimate" : "provider-measured";
	const snapshot: BudgetSnapshot = {
		workflowId,
		scope: envelope?.scope ?? null,
		unit: envelope?.unit ?? null,
		period: envelope ? { ...envelope.horizon } : null,
		ceiling: balance.ceiling,
		reserved: balance.reserved,
		measured: balance.measured,
		estimated: balance.estimated,
		unknown: balance.unknownOps,
		remaining: balance.remaining,
		provenance,
		status: "unknown",
		policy: envelope?.policy ?? "frugal",
		...(envelope?.maxLiveCalls !== undefined ? { maxLiveCalls: envelope.maxLiveCalls } : {}),
		...(envelope?.maxSubagents !== undefined ? { maxSubagents: envelope.maxSubagents } : {}),
	};
	if (read.state === "unknown") {
		snapshot.stopReason = `budget_${read.reason}`;
	} else if (read.envelope.status === "closed") {
		snapshot.status = "closed";
	} else if (read.envelope.status === "exhausted" || balance.remaining <= 0) {
		snapshot.status = "stopped";
		snapshot.stopReason = "budget_exhausted";
	} else {
		snapshot.status = "active";
	}
	return snapshot;
}

/** The snapshot of the workflow `sessionManager` is linked to; `null` while unlinked (`get_budget`, automation status). */
export async function linkedBudgetSnapshot(
	sessionManager: { getWorkflowId(): string | undefined },
	dir?: string,
): Promise<BudgetSnapshot | null> {
	const workflowId = sessionManager.getWorkflowId();
	return workflowId ? budgetSnapshot(workflowId, dir) : null;
}

/** Compact status-line text: `$1.20/$5.00 stopped`. */
export function formatBudgetSegment(snapshot: BudgetSnapshot): string {
	const used = snapshot.ceiling - snapshot.remaining;
	const fmt = (n: number): string => (snapshot.unit === "tokens" ? `${Math.round(n)}` : `$${n.toFixed(2)}`);
	const label = snapshot.status === "active" ? "" : ` ${snapshot.status}`;
	return `budget ${fmt(used)}/${fmt(snapshot.ceiling)}${label}${(snapshot.policy ?? "frugal") === "frugal" ? " · frugal" : ""}`;
}

/** An amount for display: dollars to cents, tokens as whole numbers (never float noise). */
export function formatBudgetAmount(n: number, unit: string | null | undefined): string {
	return unit === "tokens" ? `${Math.round(n)}` : `$${n.toFixed(2)}`;
}

/** Multi-line `/budget show` text. */
export function describeBudgetSnapshot(s: BudgetSnapshot): string {
	const f = (n: number): string => formatBudgetAmount(n, s.unit);
	const lines = [
		`Budget ${s.workflowId}: ${s.status}${s.stopReason ? ` (${s.stopReason})` : ""}`,
		`  policy ${s.policy ?? "frugal"}${(s.policy ?? "frugal") === "frugal" ? " (spend the minimum; the ceiling is a backstop)" : ""} · ${f(s.ceiling - s.remaining)} of ${f(s.ceiling)} spent${s.maxLiveCalls !== undefined ? ` · max ${s.maxLiveCalls} live calls` : ""}${s.maxSubagents !== undefined ? ` · max ${s.maxSubagents} subagents` : ""}`,
		`  ceiling ${f(s.ceiling)}, remaining ${f(s.remaining)}`,
		`  reserved ${s.reserved}, measured ${s.measured}, estimated ${s.estimated}, unknown ops ${s.unknown}`,
		`  provenance ${s.provenance}${s.scope ? `, scope ${s.scope}` : ""}${s.period ? `, from ${s.period.start}${s.period.end ? ` to ${s.period.end}` : ""}` : ""}`,
	];
	return lines.join("\n");
}

/**
 * Report reservations a previous process left open on `workflowId` as `budget_interrupted`.
 * They stay reserved (never guessed settled); returns their operation ids.
 */
export async function reportInterruptedOperations(workflowId: string, dir: string = budgetsDir()): Promise<string[]> {
	const open = await new BudgetLedger(workflowId, dir).reconcileInterrupted();
	for (const operationId of open) {
		emitBudgetEvent({ kind: "budget_interrupted", workflowId, operationId, reason: "previous_process_ended" });
	}
	return open;
}
