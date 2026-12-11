/**
 * `/budget create|raise|close|show`: the owner's decisions on the session's workflow envelope.
 * Create and raise open the host confirmation dialog, recorded as an approval whose id the
 * decision spends.
 */
import * as os from "node:os";
import type { ApprovalRegistry } from "../automation/observe-control";
import type { SessionManager } from "../session/session-manager";
import {
	BUDGET_CREATE_KIND,
	BUDGET_RAISE_KIND,
	closeEnvelope,
	createEnvelope,
	describeEnvelope,
	raiseEnvelope,
	showEnvelope,
} from "./decisions";
import type { BudgetUnit, EnvelopePolicy } from "./envelope-store";
import { describeBudgetSnapshot, sessionBudgetSnapshot } from "./visibility";

export const BUDGET_USAGE =
	"Usage: /budget create <ceiling> [usd|tokens] [--policy frugal|standard] [--max-calls n] [--max-subagents n] | raise <ceiling> | close | show";

/** `--policy`, `--max-calls` and `--max-subagents` of `/budget create`; a string is a usage error. */
export function parseCreateFlags(
	words: readonly string[],
): { policy?: EnvelopePolicy; maxLiveCalls?: number; maxSubagents?: number } | string {
	const out: { policy?: EnvelopePolicy; maxLiveCalls?: number; maxSubagents?: number } = {};
	for (let i = 0; i < words.length; i++) {
		const flag = words[i];
		const value = words[i + 1];
		if (flag === "--policy") {
			if (value !== "frugal" && value !== "standard") return "--policy takes frugal or standard";
			out.policy = value;
		} else if (flag === "--max-calls" || flag === "--max-subagents") {
			const n = Number(value);
			if (!Number.isInteger(n) || n < 0) return `${flag} takes a non-negative integer`;
			if (flag === "--max-calls") out.maxLiveCalls = n;
			else out.maxSubagents = n;
		} else continue;
		i++;
	}
	return out;
}

/** How long the confirmation stays open before it counts as a timeout. */
const CONFIRM_TIMEOUT_MS = 120_000;

export interface BudgetCommandHost {
	approvals: ApprovalRegistry;
	sessionManager: Pick<SessionManager, "getWorkflowId" | "linkWorkflow" | "getSessionId" | "getEntries">;
	confirm(title: string, message: string, signal: AbortSignal): Promise<boolean>;
	showStatus(message: string): void;
	showError(message: string): void;
}

async function approve(host: BudgetCommandHost, kind: string, title: string, effect: string): Promise<string> {
	const signal = AbortSignal.timeout(CONFIRM_TIMEOUT_MS);
	const approvalId = host.approvals.open(kind, title, effect, CONFIRM_TIMEOUT_MS);
	let confirmed = false;
	try {
		confirmed = await host.confirm(title, effect, signal);
	} catch {
		confirmed = false;
	}
	host.approvals.resolve(approvalId, confirmed ? "approved" : signal.aborted ? "timeout" : "denied");
	return approvalId;
}

export async function runBudgetCommand(host: BudgetCommandHost, args: string): Promise<void> {
	const [action = "show", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const linked = host.sessionManager.getWorkflowId();
	try {
		switch (action) {
			case "show": {
				const snapshot = await sessionBudgetSnapshot(host.sessionManager);
				if (!snapshot)
					return host.showStatus("No workflow budget is linked and no cost is recorded for this session");
				return host.showStatus(describeBudgetSnapshot(snapshot));
			}
			case "create": {
				const ceiling = Number(rest[0]);
				const unit = (rest[1]?.startsWith("--") ? "usd" : (rest[1] ?? "usd")) as BudgetUnit;
				const flags = parseCreateFlags(rest.slice(1));
				if (typeof flags === "string") return host.showError(flags);
				if (!Number.isFinite(ceiling) || ceiling <= 0 || (unit !== "usd" && unit !== "tokens")) {
					return host.showError(BUDGET_USAGE);
				}
				const workflowId = linked ?? `wf-${host.sessionManager.getSessionId()}`;
				const approvalId = await approve(
					host,
					BUDGET_CREATE_KIND,
					"Create budget?",
					`Create budget ${workflowId} with a ceiling of ${ceiling} ${unit}.`,
				);
				const envelope = await createEnvelope(
					{ workflowId, owner: os.userInfo().username, scope: "workflow", unit, ceiling, ...flags },
					{ approvalId },
					host.approvals,
					host.sessionManager,
				);
				return host.showStatus(describeEnvelope(workflowId, { state: "known", envelope }));
			}
			case "raise": {
				const ceiling = Number(rest[0]);
				if (!Number.isFinite(ceiling) || ceiling <= 0) return host.showError(BUDGET_USAGE);
				if (!linked) return host.showError("No workflow budget is linked to this session");
				const approvalId = await approve(
					host,
					BUDGET_RAISE_KIND,
					"Raise budget?",
					`${describeEnvelope(linked, await showEnvelope(linked))}\n\nRaise the ceiling to ${ceiling}.`,
				);
				const envelope = await raiseEnvelope(linked, ceiling, { approvalId }, host.approvals);
				return host.showStatus(describeEnvelope(linked, { state: "known", envelope }));
			}
			case "close": {
				if (!linked) return host.showError("No workflow budget is linked to this session");
				const envelope = await closeEnvelope(linked);
				return host.showStatus(describeEnvelope(linked, { state: "known", envelope }));
			}
			default:
				return host.showError(BUDGET_USAGE);
		}
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
