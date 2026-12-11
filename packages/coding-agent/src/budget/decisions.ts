/**
 * Owner decisions on a workflow budget envelope: create, raise, close, show.
 *
 * Creating or raising a cap spends one host approval (an `approvalId` from {@link ApprovalRegistry}
 * resolved `approved` for that decision's kind); without it the decision is refused. Closing only
 * reduces what may run, so it needs no approval.
 */
import type { ApprovalRegistry } from "../automation/observe-control";
import {
	type BudgetScope,
	type BudgetUnit,
	budgetsDir,
	type EnvelopePolicy,
	type EnvelopeRead,
	readEnvelope,
	reviseEnvelope,
	type WorkflowEnvelope,
	writeEnvelope,
} from "./envelope-store";
import { emitBudgetEvent } from "./events";

export const BUDGET_CREATE_KIND = "budget_create";
export const BUDGET_RAISE_KIND = "budget_raise";

/** Proof that the owner approved this decision at the host. */
export interface ApprovalProof {
	approvalId: string;
}

export type ApprovalLedger = Pick<ApprovalRegistry, "consume">;

export interface EnvelopeSpec {
	workflowId: string;
	owner: string;
	scope: BudgetScope;
	unit: BudgetUnit;
	ceiling: number;
	horizonEnd?: string;
	allowedEffects?: string[];
	/** Default frugal. */
	policy?: EnvelopePolicy;
	maxLiveCalls?: number;
	maxSubagents?: number;
}

export class BudgetApprovalError extends Error {
	constructor(kind: string) {
		super(`Budget ${kind.replace("budget_", "")} refused: no granted approval`);
		this.name = "BudgetApprovalError";
	}
}

function spend(
	approvals: ApprovalLedger,
	proof: ApprovalProof | undefined,
	kind: string,
): asserts proof is ApprovalProof {
	if (!proof || !approvals.consume(proof.approvalId, kind)) throw new BudgetApprovalError(kind);
}

function checkCeiling(ceiling: number): void {
	if (!Number.isFinite(ceiling) || ceiling <= 0) throw new Error(`Budget ceiling must be a positive number`);
}

/** Write a new active envelope and link the session to its workflow. */
export async function createEnvelope(
	spec: EnvelopeSpec,
	proof: ApprovalProof | undefined,
	approvals: ApprovalLedger,
	session: { linkWorkflow(workflowId: string): unknown },
	dir: string = budgetsDir(),
): Promise<WorkflowEnvelope> {
	checkCeiling(spec.ceiling);
	const existing = await readEnvelope(spec.workflowId, dir);
	if (existing.state === "known" && existing.envelope.status !== "closed") {
		throw new Error(`Budget envelope ${spec.workflowId} already exists; raise or close it`);
	}
	spend(approvals, proof, BUDGET_CREATE_KIND);
	const now = new Date().toISOString();
	const envelope: WorkflowEnvelope = {
		workflowId: spec.workflowId,
		owner: spec.owner,
		scope: spec.scope,
		unit: spec.unit,
		horizon: spec.horizonEnd === undefined ? { start: now } : { start: now, end: spec.horizonEnd },
		ceiling: spec.ceiling,
		revision: existing.state === "known" ? existing.envelope.revision + 1 : 1,
		allowedEffects: spec.allowedEffects ?? [],
		approvedAt: now,
		approvedBy: proof.approvalId,
		status: "active",
		policy: spec.policy ?? "frugal",
		...(spec.maxLiveCalls !== undefined ? { maxLiveCalls: spec.maxLiveCalls } : {}),
		...(spec.maxSubagents !== undefined ? { maxSubagents: spec.maxSubagents } : {}),
	};
	await writeEnvelope(envelope, dir);
	session.linkWorkflow(spec.workflowId);
	emitBudgetEvent({
		kind: "budget_revised",
		workflowId: envelope.workflowId,
		revision: envelope.revision,
		reason: "created",
	});
	return envelope;
}

/** Raise the ceiling of a known envelope; bumps its revision by one. */
export async function raiseEnvelope(
	workflowId: string,
	ceiling: number,
	proof: ApprovalProof | undefined,
	approvals: ApprovalLedger,
	dir: string = budgetsDir(),
): Promise<WorkflowEnvelope> {
	checkCeiling(ceiling);
	const current = await readEnvelope(workflowId, dir);
	if (current.state !== "known") throw new Error(`Budget envelope ${workflowId} is ${current.reason}`);
	if (current.envelope.status === "closed") throw new Error(`Budget envelope ${workflowId} is closed`);
	if (ceiling <= current.envelope.ceiling) {
		throw new Error(`New ceiling ${ceiling} does not raise the current ceiling ${current.envelope.ceiling}`);
	}
	spend(approvals, proof, BUDGET_RAISE_KIND);
	const envelope = await reviseEnvelope(
		workflowId,
		current.envelope.revision,
		{ ceiling, status: "active", approvedAt: new Date().toISOString(), approvedBy: proof.approvalId },
		dir,
	);
	emitBudgetEvent({
		kind: "budget_revised",
		workflowId,
		revision: envelope.revision,
		amount: ceiling,
		reason: "raised",
	});
	return envelope;
}

/** Close an envelope: no new work is admitted against it. */
export async function closeEnvelope(workflowId: string, dir: string = budgetsDir()): Promise<WorkflowEnvelope> {
	const current = await readEnvelope(workflowId, dir);
	if (current.state !== "known") throw new Error(`Budget envelope ${workflowId} is ${current.reason}`);
	const envelope = await reviseEnvelope(workflowId, current.envelope.revision, { status: "closed" }, dir);
	emitBudgetEvent({ kind: "budget_revised", workflowId, revision: envelope.revision, reason: "closed" });
	return envelope;
}

export function showEnvelope(workflowId: string, dir: string = budgetsDir()): Promise<EnvelopeRead> {
	return readEnvelope(workflowId, dir);
}

/** Whether new work may start under this read: only a known, active envelope admits. */
export function isAdmissionOpen(read: EnvelopeRead): boolean {
	return read.state === "known" && read.envelope.status === "active";
}

/** One-line summary of an envelope read for UI and endpoint messages. */
export function describeEnvelope(workflowId: string, read: EnvelopeRead): string {
	if (read.state === "unknown") return `Budget ${workflowId}: unknown (${read.reason})`;
	const e = read.envelope;
	return `Budget ${workflowId}: ${e.status}, ceiling ${e.ceiling} ${e.unit}, revision ${e.revision}${e.horizon.end ? `, ends ${e.horizon.end}` : ""}`;
}
