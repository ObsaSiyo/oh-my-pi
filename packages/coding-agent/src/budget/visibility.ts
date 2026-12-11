/**
 * One read of a workflow budget for every surface (automation status, `get_budget` RPC, status
 * line, `/budget show`). Computed from the envelope and the ledger only; carries no owner,
 * approver or account identity.
 */
import type { Provenance } from "./ledger";
import { type BudgetScope, type BudgetUnit, budgetsDir, readEnvelope } from "./envelope-store";
import { emitBudgetEvent } from "./events";
import { BudgetLedger } from "./ledger";

/**
 * Spend no omp ledger observes, attached to every report: external commands (tools, scripts),
 * providers that report no charge, and charges made outside omp.
 */
export const COST_EXCLUSIONS = ["external-commands", "unmetered-providers", "charges-outside-omp"] as const;
export type CostExclusion = (typeof COST_EXCLUSIONS)[number];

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
	/** Operations settled from an aborted or failed stream's reported usage. */
	partial: number;
	/** Settled spend beyond the operations' reservations, late settlements included. */
	overrun: number;
	remaining: number;
	/** Aggregate label; catalog-priced amounts count as `estimate`. */
	provenance: Exclude<Provenance, "catalog-estimate">;
	status: BudgetSnapshotStatus;
	stopReason?: string;
	/** What the totals never include ({@link COST_EXCLUSIONS}). */
	exclusions: CostExclusion[];
}

export async function budgetSnapshot(workflowId: string, dir: string = budgetsDir()): Promise<BudgetSnapshot> {
	const read = await readEnvelope(workflowId, dir);
	const envelope = read.state === "known" ? read.envelope : undefined;
	const balance = await new BudgetLedger(workflowId, dir).balance(envelope?.ceiling ?? 0);
	const provenance: BudgetSnapshot["provenance"] =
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
		partial: balance.partialOps,
		overrun: balance.overrun,
		remaining: balance.remaining,
		provenance,
		status: "unknown",
		exclusions: [...COST_EXCLUSIONS],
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
	return `budget ${fmt(used)}/${fmt(snapshot.ceiling)}${label}`;
}

/** Multi-line `/budget show` text. */
export function describeBudgetSnapshot(s: BudgetSnapshot): string {
	const unit = s.unit ?? "";
	const lines = [
		`Budget ${s.workflowId}: ${s.status}${s.stopReason ? ` (${s.stopReason})` : ""}`,
		`  ceiling ${s.ceiling} ${unit}, remaining ${s.remaining} ${unit}`,
		`  reserved ${s.reserved}, measured ${s.measured}, estimated ${s.estimated}, unknown ops ${s.unknown}, partial ops ${s.partial}, overrun ${s.overrun}`,
		`  provenance ${s.provenance}${s.scope ? `, scope ${s.scope}` : ""}${s.period ? `, from ${s.period.start}${s.period.end ? ` to ${s.period.end}` : ""}` : ""}`,
		`  excludes ${s.exclusions.join(", ")}`,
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
