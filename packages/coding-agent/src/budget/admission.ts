/**
 * Ordered admission of new work (B4): queued prompts, loop starts and replays, scheduled prompts,
 * goal starts and resumes. Every applicable gate is checked in a fixed order and the first refusal
 * wins, naming its gate. In-flight work is never retracted; only new admission stops.
 */
import { resolveUsedFraction, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai";
import type { Goal } from "../tools/details/goal";
import type { CostGateApi } from "../session/cost-gate";
import { isAdmissionOpen } from "./decisions";
import { budgetsDir, readEnvelope } from "./envelope-store";
import { emitBudgetEvent } from "./events";
import { BudgetLedger } from "./ledger";
import {
	boundFor,
	DEFAULT_WORKFLOW_HEADROOM,
	envelopePreflight,
	type UpperBound,
	WORKFLOW_ENVELOPE_GATE,
} from "./workflow-gate";

/** Gates in evaluation order. */
export const ADMISSION_GATES = [
	"provider-quota",
	"session.maxCost",
	WORKFLOW_ENVELOPE_GATE,
	"goal-token-budget",
	"turn-cap",
	"max-time",
] as const;

export type AdmissionGate = (typeof ADMISSION_GATES)[number];

/** Usage reports older than this are stale: the provider-quota gate skips them. */
export const USAGE_REPORT_FRESH_MS = 6 * 60_000;

export interface AdmissionRefusal {
	ok: false;
	gate: AdmissionGate;
	reason: string;
}

export type AdmissionResult = { ok: true } | AdmissionRefusal;

export interface AdmissionContext {
	/** Epoch ms of the decision; defaults to now. */
	now?: number;
	/** Cached `omp usage` data for the active model; a stale or missing snapshot is skipped. */
	quota?: {
		provider: string;
		modelId?: string;
		reports: readonly UsageReport[] | undefined;
		/** Whether `limit` belongs to the account this session sends with; all match when absent. */
		matches?: (report: UsageReport, limit: UsageLimit) => boolean;
	};
	/** The session tree's cost gate (`session.maxCost`). */
	costGate?: Pick<CostGateApi, "check">;
	/** Linked workflow; its envelope must be known, active and hold admissible balance. */
	workflowId?: string;
	/**
	 * What the work's next request would reserve (`requestReservation`); admission then applies
	 * the gate's own test. Without it, any admissible balance admits.
	 */
	reservation?: UpperBound;
	/** Directory holding envelopes and ledgers; defaults to {@link budgetsDir}. */
	budgetsDir?: string;
	/** Goal whose token budget the new work continues. */
	goal?: Goal;
	/** Remaining turns/attempts of the bound that admits the work. */
	turnsRemaining?: number;
	/** Wall-time limit (epoch ms). */
	deadlineAt?: number;
}

function refuse(gate: AdmissionGate, reason: string): AdmissionRefusal {
	return { ok: false, gate, reason: `${gate}: ${reason}` };
}

function exhaustedQuota(ctx: NonNullable<AdmissionContext["quota"]>, now: number): string | undefined {
	for (const report of ctx.reports ?? []) {
		if (report.provider !== ctx.provider || now - report.fetchedAt > USAGE_REPORT_FRESH_MS) continue;
		for (const limit of report.limits) {
			if (limit.scope.modelId && ctx.modelId && limit.scope.modelId !== ctx.modelId) continue;
			if (ctx.matches && !ctx.matches(report, limit)) continue;
			const resetsAt = limit.window?.resetsAt;
			if (resetsAt !== undefined && resetsAt <= now) continue;
			const used = resolveUsedFraction(limit);
			if (limit.status !== "exhausted" && !(used !== undefined && used >= 1)) continue;
			const reset = resetsAt === undefined ? "" : ` until ${new Date(resetsAt).toISOString()}`;
			return `${ctx.provider} ${limit.label} limit is exhausted${reset}`;
		}
	}
	return undefined;
}

async function workflowRefusal(
	workflowId: string,
	dir: string,
	reservation: UpperBound | undefined,
): Promise<string | undefined> {
	const read = await readEnvelope(workflowId, dir);
	if (read.state === "unknown") {
		return `envelope ${workflowId} is unknown (${read.reason}); an unknown balance is not unlimited`;
	}
	const { envelope } = read;
	if (!isAdmissionOpen(read)) return `envelope ${workflowId} is ${envelope.status}`;
	const balance = await new BudgetLedger(workflowId, dir).balance(envelope.ceiling);
	if (reservation === undefined) {
		if (balance.remaining - envelope.ceiling * DEFAULT_WORKFLOW_HEADROOM > 0) return undefined;
		return `envelope ${workflowId} has no admissible balance (${Math.max(0, balance.remaining)} of ${envelope.ceiling} ${envelope.unit} remaining)`;
	}
	// The same preflight the workflow gate applies to the request this work would send: its
	// estimate plus the open reservations of concurrent operations against the envelope.
	const amount = boundFor(envelope.unit, reservation);
	if (amount === undefined) {
		return `envelope ${workflowId}: no reliable upper bound in ${envelope.unit} (unknown model price or max output)`;
	}
	const estimate = envelopePreflight(envelope, amount, balance, DEFAULT_WORKFLOW_HEADROOM);
	if (estimate.fits) return undefined;
	return `envelope ${workflowId}: reserving ${amount} ${envelope.unit} with ${estimate.concurrent} reserved by concurrent operations exceeds the admissible ${estimate.admissible} of ${envelope.ceiling}`;
}

/** Checks every applicable gate in {@link ADMISSION_GATES} order; the first refusal wins. */
export async function evaluateAdmission(ctx: AdmissionContext): Promise<AdmissionResult> {
	const now = ctx.now ?? Date.now();
	if (ctx.quota) {
		const reason = exhaustedQuota(ctx.quota, now);
		if (reason) return refuse("provider-quota", reason);
	}
	const cost = ctx.costGate?.check();
	if (cost) return refuse("session.maxCost", cost.message);
	if (ctx.workflowId) {
		const reason = await workflowRefusal(ctx.workflowId, ctx.budgetsDir ?? budgetsDir(), ctx.reservation);
		if (reason) return refuse(WORKFLOW_ENVELOPE_GATE, reason);
	}
	const goal = ctx.goal;
	if (goal?.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget) {
		return refuse("goal-token-budget", `goal used ${goal.tokensUsed} of its ${goal.tokenBudget} token budget`);
	}
	if (ctx.turnsRemaining !== undefined && ctx.turnsRemaining <= 0) {
		return refuse("turn-cap", "no turns or attempts remain");
	}
	if (ctx.deadlineAt !== undefined && now >= ctx.deadlineAt) {
		return refuse("max-time", `the time limit passed at ${new Date(ctx.deadlineAt).toISOString()}`);
	}
	return { ok: true };
}

/** Reports a refusal as a `budget_refused` event. */
export function reportAdmissionRefusal(refusal: AdmissionRefusal, workflowId: string | undefined): void {
	emitBudgetEvent({ kind: "budget_refused", gate: refusal.gate, reason: refusal.reason, workflowId });
}
