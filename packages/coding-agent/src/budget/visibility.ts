/**
 * One read of a workflow budget for every surface (automation status, `get_budget` RPC, status
 * line, `/budget show`). Computed from the envelope and the ledger only; carries no owner,
 * approver or account identity.
 */
import { type BudgetScope, type BudgetUnit, budgetsDir, readEnvelope } from "./envelope-store";
import { emitBudgetEvent } from "./events";
import { BudgetLedger, type LedgerEntry, type Provenance } from "./ledger";
import { costLedgerDir, historicalGap, type OperationChannel, operationTotals } from "./operation";

/**
 * Spend no omp ledger observes, attached to every report: external commands (tools, scripts),
 * providers that report no charge, and charges made outside omp.
 */
export const COST_EXCLUSIONS = ["external-commands", "unmetered-providers", "charges-outside-omp"] as const;
export type CostExclusion = (typeof COST_EXCLUSIONS)[number];

/** `stopped`: admission ended on cost (never reported as `completed`). */
export type BudgetSnapshotStatus = "active" | "stopped" | "closed" | "unknown";

/** Reasons the totals are uncertain or need attention; a stop is reported by `status`. */
export type CostWarning = "historical_gap" | "unknown_charges" | "partial_charges" | "overrun";

/** One ledger operation's settled amount; `amount` is `null` while open, released or unknown. */
export interface BudgetOperation {
	operationId: string;
	channel: OperationChannel | null;
	parentOperationId: string | null;
	amount: number | null;
	state: "open" | "settled" | "unknown" | "released";
}

/** The session file whose assistant messages are checked for charges the ledger never saw. */
export interface SnapshotSession {
	sessionId: string;
	assistantTimestamps: readonly number[];
}

export interface BudgetSnapshot {
	/** A linked workflow envelope. */
	source: "workflow";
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
	/** Measured plus estimated settled spend; equals the sum of `byChannel`. */
	spent: number;
	/** Settled spend by operation channel (`untagged`: rows written before tagging). */
	byChannel: Partial<Record<OperationChannel | "untagged", number>>;
	operations: BudgetOperation[];
	/** Settled operations by provenance. */
	provenanceCounts: { measured: number; estimated: number; unknown: number };
	/** Assistant messages of the session that predate its first ledger row: charges never recorded. */
	historicalGap: number;
	/** Ceiling less reserved and settled spend; see `remainingUncertain`. */
	remaining: number;
	/** `true` when a historical gap or unknown charges mean `remaining` may overstate the balance. */
	remainingUncertain?: boolean;
	warnings: CostWarning[];
	/** Aggregate label; catalog-priced amounts count as `estimate`. */
	provenance: Exclude<Provenance, "catalog-estimate">;
	status: BudgetSnapshotStatus;
	stopReason?: string;
	/** Spending policy (B8); frugal unless the envelope says standard. */
	policy?: "frugal" | "standard";
	maxLiveCalls?: number;
	maxSubagents?: number;
	/** What the totals never include ({@link COST_EXCLUSIONS}). */
	exclusions: CostExclusion[];
}

/**
 * An unlinked root session's cost ledger: totals with no ceiling, so `remaining` is unknown.
 * Local surfaces only; the `get_budget` wire contract keeps numeric `ceiling` and `remaining`.
 */
export type SessionCostSnapshot = Omit<BudgetSnapshot, "source" | "ceiling" | "remaining" | "remainingUncertain"> & {
	source: "session";
	ceiling: null;
	remaining: null;
};

export async function budgetSnapshot(
	workflowId: string,
	dir: string = budgetsDir(),
	session?: SnapshotSession,
	costDir: string = costLedgerDir(),
): Promise<BudgetSnapshot> {
	const read = await readEnvelope(workflowId, dir);
	const envelope = read.state === "known" ? read.envelope : undefined;
	const ledger = new BudgetLedger(workflowId, dir);
	const ceiling = envelope?.ceiling ?? 0;
	// A workflow-linked session may have spent unlinked first (gate parity: both ledgers count).
	const gapEntries = session ? await new BudgetLedger(session.sessionId, costDir).entries() : [];
	const snapshot = await snapshotOf(workflowId, ledger, ceiling, session, gapEntries);
	snapshot.scope = envelope?.scope ?? null;
	snapshot.unit = envelope?.unit ?? null;
	snapshot.period = envelope ? { ...envelope.horizon } : null;
	snapshot.policy = envelope?.policy ?? "frugal";
	if (envelope?.maxLiveCalls !== undefined) snapshot.maxLiveCalls = envelope.maxLiveCalls;
	if (envelope?.maxSubagents !== undefined) snapshot.maxSubagents = envelope.maxSubagents;
	const exhausted = ceiling - snapshot.reserved - snapshot.spent <= 0;
	if (read.state === "unknown") {
		snapshot.stopReason = `budget_${read.reason}`;
	} else if (read.envelope.status === "closed") {
		snapshot.status = "closed";
	} else if (read.envelope.status === "exhausted" || exhausted) {
		snapshot.status = "stopped";
		snapshot.stopReason = "budget_exhausted";
	} else {
		snapshot.status = "active";
	}
	return snapshot;
}

/** The cost ledger of an unlinked root session: totals with no ceiling, so `remaining` is always unknown. */
export async function sessionCostSnapshot(
	session: SnapshotSession,
	costDir: string = costLedgerDir(),
): Promise<SessionCostSnapshot> {
	const ledger = new BudgetLedger(session.sessionId, costDir);
	const { source: _source, ceiling: _ceiling, remaining: _remaining, remainingUncertain: _u, ...base } =
		await snapshotOf(session.sessionId, ledger, 0, session, []);
	return { ...base, source: "session", ceiling: null, remaining: null, scope: "session", unit: "usd", status: "active" };
}

async function snapshotOf(
	workflowId: string,
	ledger: BudgetLedger,
	ceiling: number,
	session: SnapshotSession | undefined,
	extraGapEntries: readonly LedgerEntry[],
): Promise<BudgetSnapshot> {
	const entries = await ledger.entries();
	const balance = await ledger.balance(ceiling);
	const totals = operationTotals(entries);
	const gap = session
		? historicalGap([...entries, ...extraGapEntries], session.sessionId, session.assistantTimestamps)
		: 0;
	let measuredOps = 0;
	let estimatedOps = 0;
	for (const e of entries) {
		if (e.kind !== "settle") continue;
		if (e.provenance === "provider-measured") measuredOps++;
		else if (e.provenance !== "unknown") estimatedOps++;
	}
	const warnings: CostWarning[] = [];
	if (gap > 0) warnings.push("historical_gap");
	if (balance.unknownOps > 0) warnings.push("unknown_charges");
	if (balance.partialOps > 0) warnings.push("partial_charges");
	if (balance.overrun > 0) warnings.push("overrun");
	const uncertain = gap > 0 || balance.unknownOps > 0;
	return {
		source: "workflow",
		workflowId,
		scope: null,
		unit: null,
		period: null,
		ceiling,
		reserved: balance.reserved,
		measured: balance.measured,
		estimated: balance.estimated,
		unknown: balance.unknownOps,
		partial: balance.partialOps,
		overrun: balance.overrun,
		spent: balance.measured + balance.estimated,
		byChannel: totals.byChannel,
		operations: totals.operations.map(op => ({
			operationId: op.operationId,
			channel: op.channel ?? null,
			parentOperationId: op.parentOperationId ?? null,
			amount: op.amount ?? null,
			state: op.state,
		})),
		provenanceCounts: { measured: measuredOps, estimated: estimatedOps, unknown: balance.unknownOps },
		historicalGap: gap,
		remaining: balance.remaining,
		...(uncertain ? { remainingUncertain: true } : {}),
		warnings,
		provenance:
			balance.unknownOps > 0 || gap > 0 ? "unknown" : balance.estimated > 0 ? "estimate" : "provider-measured",
		status: "unknown",
		exclusions: [...COST_EXCLUSIONS],
	};
}

/** What a snapshot needs of a session: its workflow link, id and assistant message times. */
export interface SnapshotSessionManager {
	getWorkflowId?(): string | undefined;
	getSessionId(): string;
	getEntries(): ReadonlyArray<{ type: string; message?: { role: string; timestamp?: number } }>;
}

function snapshotSession(manager: SnapshotSessionManager): SnapshotSession {
	const assistantTimestamps: number[] = [];
	for (const entry of manager.getEntries()) {
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "assistant" && typeof message.timestamp === "number") {
			assistantTimestamps.push(message.timestamp);
		}
	}
	return { sessionId: manager.getSessionId(), assistantTimestamps };
}

/** The snapshot of the workflow `sessionManager` is linked to; `null` while unlinked (automation status). */
export async function linkedBudgetSnapshot(
	sessionManager: { getWorkflowId(): string | undefined },
	dir?: string,
): Promise<BudgetSnapshot | null> {
	const workflowId = sessionManager.getWorkflowId();
	return workflowId ? budgetSnapshot(workflowId, dir) : null;
}

/**
 * The cost picture of a session for `/budget show`, `get_budget` and the status line: its linked
 * workflow's snapshot, else its root-session cost ledger once that has rows, else `null`.
 * Both flag assistant messages the ledger never recorded as a historical gap.
 */
export async function sessionBudgetSnapshot(
	sessionManager: SnapshotSessionManager,
	dirs: { budgets?: string; costs?: string } = {},
): Promise<BudgetSnapshot | SessionCostSnapshot | null> {
	const session = snapshotSession(sessionManager);
	const costDir = dirs.costs ?? costLedgerDir();
	const workflowId = sessionManager.getWorkflowId?.();
	if (workflowId) return budgetSnapshot(workflowId, dirs.budgets ?? budgetsDir(), session, costDir);
	const snapshot = await sessionCostSnapshot(session, costDir);
	return snapshot.operations.length > 0 ? snapshot : null;
}

/** Compact status-line text: `budget $1.20/$5.00 stopped`, `cost $0.40?` (`?`: uncertain total). */
export function formatBudgetSegment(snapshot: BudgetSnapshot | SessionCostSnapshot): string {
	const fmt = (n: number): string => (snapshot.unit === "tokens" ? `${Math.round(n)}` : `$${n.toFixed(2)}`);
	const used = snapshot.reserved + snapshot.spent;
	const uncertain = snapshot.historicalGap > 0 || snapshot.unknown > 0 ? "?" : "";
	const label = snapshot.status === "active" ? "" : ` ${snapshot.status}`;
	const policy = (snapshot.policy ?? "frugal") === "frugal" ? " · frugal" : "";
	if (snapshot.ceiling === null) return `cost ${fmt(used)}${uncertain}${label}`;
	return `budget ${fmt(used)}${uncertain}/${fmt(snapshot.ceiling)}${label}${policy}`;
}

/** An amount for display: dollars to cents, tokens as whole numbers (never float noise). */
export function formatBudgetAmount(n: number, unit: string | null | undefined): string {
	return unit === "tokens" ? `${Math.round(n)}` : `$${n.toFixed(2)}`;
}

/** Multi-line `/budget show` text. */
export function describeBudgetSnapshot(s: BudgetSnapshot | SessionCostSnapshot): string {
	const unit = s.unit ?? "";
	const title = s.source === "session" ? `Session cost ${s.workflowId}` : `Budget ${s.workflowId}`;
	const remaining = s.remaining === null || (s as BudgetSnapshot).remainingUncertain ? "unknown" : `${s.remaining} ${unit}`;
	const channels = Object.entries(s.byChannel)
		.map(([channel, amount]) => `${channel} ${amount}`)
		.join(", ");
	const policy = s.policy ?? "frugal";
	const f = (n: number): string => formatBudgetAmount(n, s.unit);
	const lines = [
		`${title}: ${s.status}${s.stopReason ? ` (${s.stopReason})` : ""}`,
		...(s.source === "workflow"
			? [
					`  policy ${policy}${policy === "frugal" ? " (spend the minimum; the ceiling is a backstop)" : ""} · ${f(s.ceiling - s.remaining)} of ${f(s.ceiling)} spent${s.maxLiveCalls !== undefined ? ` · max ${s.maxLiveCalls} live calls` : ""}${s.maxSubagents !== undefined ? ` · max ${s.maxSubagents} subagents` : ""}`,
				]
			: []),
		`  ceiling ${s.ceiling === null ? "none" : `${f(s.ceiling)} ${unit}`}, spent ${f(s.spent)} ${unit}, remaining ${remaining}`,
		`  reserved ${s.reserved}, measured ${s.measured}, estimated ${s.estimated}, unknown ops ${s.unknown}, partial ops ${s.partial}, overrun ${s.overrun}`,
		`  by channel: ${channels || "none"}; ${s.operations.length} operation(s)`,
		`  provenance ${s.provenance} (measured ${s.provenanceCounts.measured}, estimated ${s.provenanceCounts.estimated}, unknown ${s.provenanceCounts.unknown})${s.scope ? `, scope ${s.scope}` : ""}${s.period ? `, from ${s.period.start}${s.period.end ? ` to ${s.period.end}` : ""}` : ""}`,
	];
	if (s.historicalGap > 0) {
		lines.push(
			`  historical gap: ${s.historicalGap} assistant message(s) predate the cost ledger; their charges are unknown`,
		);
	}
	if (s.warnings.length > 0) lines.push(`  warnings ${s.warnings.join(", ")}`);
	lines.push(`  excludes ${s.exclusions.join(", ")}`);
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
