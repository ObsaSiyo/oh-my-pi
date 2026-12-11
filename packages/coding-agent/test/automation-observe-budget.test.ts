import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createBudgetObservation } from "../src/automation/observe-budget";
import type { ApprovalOutcome, ObservationContext } from "../src/automation/observe-context";
import { ApprovalRegistry } from "../src/automation/observe-control";
import { ObservationJournal } from "../src/automation/observation";
import { BUDGET_CREATE_KIND, createEnvelope, showEnvelope } from "../src/budget/decisions";
import type { AgentSession } from "../src/session/agent-session";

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
});
