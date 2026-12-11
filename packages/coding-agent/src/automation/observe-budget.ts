/**
 * Budget ops: `budget_show` reads the session's workflow envelope; `budget_raise` raises its
 * ceiling only after the person at the host approves it. The endpoint never raises on its own.
 */
import { BUDGET_RAISE_KIND, describeEnvelope, raiseEnvelope, showEnvelope } from "../budget/decisions";
import type { ObservationContext, ObservationModule } from "./observe-context";
import type { ApprovalRegistry } from "./observe-control";

export function createBudgetObservation(
	ctx: ObservationContext,
	approvals: ApprovalRegistry,
	dir?: string,
): ObservationModule {
	const workflowOf = (args: Record<string, unknown>): string | undefined =>
		typeof args.workflowId === "string" && args.workflowId.length > 0
			? args.workflowId
			: ctx.session().sessionManager.getWorkflowId();
	return {
		ops: {
			budget_show: {
				handler: async args => {
					const workflowId = workflowOf(args);
					if (!workflowId) return { ok: false, error: "not_found", message: "No workflow budget is linked" };
					const read = await showEnvelope(workflowId, dir);
					return { ok: true, value: { workflowId, ...read, summary: describeEnvelope(workflowId, read) } };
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
						return { ok: false, error: "denied", message: error instanceof Error ? error.message : String(error) };
					}
				},
			},
		},
		attach: () => () => {},
	};
}
