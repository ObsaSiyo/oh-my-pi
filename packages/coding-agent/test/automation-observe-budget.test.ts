import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createBudgetObservation } from "../src/automation/observe-budget";
import type { ApprovalOutcome, ObservationContext } from "../src/automation/observe-context";
import { ApprovalRegistry } from "../src/automation/observe-control";
import { ObservationJournal } from "../src/automation/observation";
import { BUDGET_CREATE_KIND, createEnvelope, showEnvelope } from "../src/budget/decisions";
import { BudgetLedger } from "../src/budget/ledger";
import { type BudgetSnapshot, linkedBudgetSnapshot } from "../src/budget/visibility";
import type { AgentSession } from "../src/session/agent-session";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import { corpusStatusFacts } from "./ui/status/fixture";

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-endpoint-"));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

async function setup(answer: "approved" | "denied") {
	const journal = new ObservationJournal("s1", { dir: null });
	const approvals = new ApprovalRegistry(journal);
	const created = approvals.open(BUDGET_CREATE_KIND, "t", "e", 0);
	approvals.resolve(created, "approved");
	await createEnvelope(
		{ workflowId: "wf-1", owner: "o", scope: "workflow", unit: "usd", ceiling: 5 },
		{ approvalId: created },
		approvals,
		{ linkWorkflow: () => "" },
		dir,
	);
	const prompts: string[] = [];
	// Same path as the host: the dialog is recorded in the registry, then resolved.
	const approve = async (kind: string, title: string, message: string): Promise<ApprovalOutcome> => {
		prompts.push(message);
		approvals.resolve(approvals.open(kind, title, message, 0), answer);
		return answer === "approved" ? "ok" : "denied";
	};
	const session = { sessionManager: { getWorkflowId: () => "wf-1" } } as unknown as AgentSession;
	const ctx: ObservationContext = {
		journal,
		session: () => session,
		sessionId: () => "s1",
		approve,
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
	};
	return { prompts, module: createBudgetObservation(ctx, approvals, dir) };
}

describe("budget endpoint ops", () => {
	it("budget_raise without approval is refused and never raises", async () => {
		const { prompts, module } = await setup("denied");
		expect(module.ops.budget_raise.approval).toBe(true);
		expect(module.ops.budget_raise.session).toBe(true);
		const result = await module.ops.budget_raise.handler({ ceiling: 50 });
		expect(result).toMatchObject({ ok: false, error: "denied" });
		expect(prompts).toHaveLength(1);
		const read = await showEnvelope("wf-1", dir);
		expect(read.state === "known" && read.envelope).toMatchObject({ ceiling: 5, revision: 1 });
	});

	it("budget_raise after approval bumps revision by one; budget_show reads it", async () => {
		const { module } = await setup("approved");
		expect(await module.ops.budget_raise.handler({ ceiling: 50 })).toMatchObject({
			ok: true,
			value: { envelope: { ceiling: 50, revision: 2 } },
		});
		expect(await module.ops.budget_show.handler({})).toMatchObject({
			ok: true,
			value: { workflowId: "wf-1", state: "known", envelope: { revision: 2 } },
		});
	});

	it("budget_raise to or below the current ceiling is invalid_argument and opens no dialog", async () => {
		const { prompts, module } = await setup("approved");
		for (const ceiling of [5, 1, 0, -3, "x"]) {
			expect(await module.ops.budget_raise.handler({ ceiling })).toMatchObject({
				ok: false,
				error: "invalid_argument",
			});
		}
		expect(prompts).toHaveLength(0);
	});

	it("budget_show carries no owner or approver identity", async () => {
		const { module } = await setup("approved");
		const shown = JSON.stringify(await module.ops.budget_show.handler({}));
		expect(shown).not.toContain('"owner"');
		expect(shown).not.toContain("approvedBy");
	});
});

describe("budget visibility surfaces", () => {
	it("automation status, get_budget and the status-line segment report the same ledger numbers", async () => {
		const { module } = await setup("approved");
		const ledger = new BudgetLedger("wf-1", dir);
		const at = new Date().toISOString();
		await ledger.append({ kind: "reserve", operationId: "a", amount: 1.5, at, revision: 1 });
		await ledger.append({
			kind: "settle",
			operationId: "a",
			amount: 1.25,
			provenance: "provider-measured",
			at,
			overrun: 0,
		});
		await ledger.append({ kind: "reserve", operationId: "b", amount: 0.5, at, revision: 1 });

		await module.refresh();
		const status = module.status!().budget as BudgetSnapshot;
		const rpc = await linkedBudgetSnapshot({ getWorkflowId: () => "wf-1" }, dir);
		expect(rpc).toEqual(status);
		expect(status).toMatchObject({
			ceiling: 5,
			reserved: 0.5,
			measured: 1.25,
			estimated: 0,
			unknown: 0,
			remaining: 3.25,
			provenance: "provider-measured",
			status: "active",
		});
		expect(JSON.stringify(status)).not.toContain("approval");

		const settings = effectiveStatusSettings({ preset: "custom", sessionAccent: false });
		const view = segmentView("budget", { ...corpusStatusFacts(), budget: rpc! }, settings);
		expect(view?.spans.map(part => part.t).join("")).toBe("budget $1.75/$5.00 · frugal");
	});

	it("labels a cost stop as stopped, never completed", async () => {
		const { module } = await setup("approved");
		const at = new Date().toISOString();
		await new BudgetLedger("wf-1", dir).append({ kind: "reserve", operationId: "a", amount: 5, at, revision: 1 });
		const snapshot = await module.refresh();
		expect(snapshot).toMatchObject({ status: "stopped", stopReason: "budget_exhausted", remaining: 0 });
	});
});
