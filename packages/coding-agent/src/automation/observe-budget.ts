/**
 * Budget ops: `budget_show` reads the session's workflow envelope; `budget_raise` raises its
 * ceiling only after the person at the host approves it. The endpoint never raises on its own.
 *
 * Budget events (reserve, settle, refuse, revise) are journaled as they happen, and `status`
 * carries `observation.budget`: the linked workflow's {@link BudgetSnapshot}, re-read after
 * every budget event and on each `budget_show`.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { BUDGET_RAISE_KIND, describeEnvelope, raiseEnvelope, showEnvelope } from "../budget/decisions";
import { onBudgetEvent } from "../budget/events";
import { type BudgetSnapshot, budgetSnapshot, linkedBudgetSnapshot } from "../budget/visibility";
import type { ObservationContext, ObservationModule } from "./observe-context";
import type { ApprovalRegistry } from "./observe-control";

export interface BudgetObservationModule extends ObservationModule {
	/** Re-read the linked workflow's snapshot that `status` reports; resolves once it is current. */
	refresh(): Promise<BudgetSnapshot | null>;
}

export function createBudgetObservation(
	ctx: ObservationContext,
	approvals: ApprovalRegistry,
	dir?: string,
): BudgetObservationModule {
	const workflowOf = (args: Record<string, unknown>): string | undefined =>
		typeof args.workflowId === "string" && args.workflowId.length > 0
			? args.workflowId
			: ctx.session().sessionManager.getWorkflowId();
	let snapshot: BudgetSnapshot | null = null;
	const refresh = async (): Promise<BudgetSnapshot | null> => {
		snapshot = await linkedBudgetSnapshot(ctx.session().sessionManager, dir);
		return snapshot;
	};
	const refreshInBackground = (): void => {
		refresh().catch(error => logger.warn("budget snapshot failed", { error: String(error) }));
	};
	return {
		refresh,
		status: () => ({ budget: snapshot }),
		ops: {
			budget_show: {
				handler: async args => {
					const workflowId = workflowOf(args);
					if (!workflowId) return { ok: false, error: "not_found", message: "No workflow budget is linked" };
					const read = await showEnvelope(workflowId, dir);
					const current = await budgetSnapshot(workflowId, dir);
					if (workflowId === ctx.session().sessionManager.getWorkflowId()) snapshot = current;
					let shown: object = read;
					if (read.state === "known") {
						// Like the snapshot, the endpoint read carries no owner or approver identity.
						const { owner: _owner, approvedBy: _approvedBy, ...envelope } = read.envelope;
						shown = { state: read.state, envelope };
					}
					return {
						ok: true,
						value: { workflowId, ...shown, snapshot: current, summary: describeEnvelope(workflowId, read) },
					};
				},
			},
			budget_raise: {
				session: true,
				approval: true,
				handler: async args => {
					const workflowId = workflowOf(args);
					if (!workflowId) return { ok: false, error: "not_found", message: "No workflow budget is linked" };
					const ceiling = Number(args.ceiling);
					if (!Number.isFinite(ceiling) || ceiling <= 0) {
						return { ok: false, error: "invalid_argument", message: "ceiling must be a positive number" };
					}
					const current = await showEnvelope(workflowId, dir);
					// Refuse a non-raise before asking the owner: there is nothing to approve.
					if (current.state === "known" && ceiling <= current.envelope.ceiling) {
						return {
							ok: false,
							error: "invalid_argument",
							message: `ceiling ${ceiling} does not raise the current ceiling ${current.envelope.ceiling}`,
						};
					}
					const outcome = await ctx.approve(
						BUDGET_RAISE_KIND,
						"Automation: raise budget?",
						`${describeEnvelope(workflowId, current)}\n\nRaise the ceiling to ${ceiling}.`,
					);
					if (outcome !== "ok") {
						return { ok: false, error: "denied", message: `budget raise not approved (${outcome})` };
					}
					const approvalId = approvals.lastApproved(BUDGET_RAISE_KIND);
					try {
						const envelope = await raiseEnvelope(
							workflowId,
							ceiling,
							approvalId ? { approvalId } : undefined,
							approvals,
							dir,
						);
						return { ok: true, value: { envelope, approvalId } };
					} catch (error) {
						return {
							ok: false,
							error: "denied",
							message: error instanceof Error ? error.message : String(error),
						};
					}
				},
			},
		},
		attach: () => {
			refreshInBackground();
			return onBudgetEvent(event => {
				const { kind, ...data } = event;
				ctx.journal.emit(kind, data, event.operationId ? { requestId: event.operationId } : undefined);
				refreshInBackground();
			});
		},
	};
}
