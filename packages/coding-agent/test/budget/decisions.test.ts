import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ApprovalRegistry } from "../../src/automation/observe-control";
import { ObservationJournal } from "../../src/automation/observation";
import {
	BUDGET_CREATE_KIND,
	BUDGET_RAISE_KIND,
	closeEnvelope,
	createEnvelope,
	isAdmissionOpen,
	raiseEnvelope,
	showEnvelope,
} from "../../src/budget/decisions";

let dir: string;
let approvals: ApprovalRegistry;
const linked: string[] = [];
const session = { linkWorkflow: (id: string) => linked.push(id) };
const spec = { workflowId: "wf-1", owner: "alice", scope: "workflow", unit: "usd", ceiling: 10 } as const;

function grant(kind: string, state: "approved" | "denied" = "approved"): string {
	const id = approvals.open(kind, "t", "e", 0);
	approvals.resolve(id, state);
	return id;
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-decisions-"));
	approvals = new ApprovalRegistry(new ObservationJournal("s1", { dir: null }));
	linked.length = 0;
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("budget decisions", () => {
	test("create needs a granted approval and links the session", async () => {
		await expect(createEnvelope(spec, undefined, approvals, session, dir)).rejects.toThrow("no granted approval");
		const denied = grant(BUDGET_CREATE_KIND, "denied");
		await expect(createEnvelope(spec, { approvalId: denied }, approvals, session, dir)).rejects.toThrow();
		const env = await createEnvelope(spec, { approvalId: grant(BUDGET_CREATE_KIND) }, approvals, session, dir);
		expect(env).toMatchObject({ revision: 1, status: "active", ceiling: 10 });
		expect(linked).toEqual(["wf-1"]);
	});

	test("raise without approval is refused and leaves the envelope unchanged", async () => {
		await createEnvelope(spec, { approvalId: grant(BUDGET_CREATE_KIND) }, approvals, session, dir);
		await expect(raiseEnvelope("wf-1", 20, undefined, approvals, dir)).rejects.toThrow("no granted approval");
		// An approval for another decision kind is not proof.
		const wrongKind = grant(BUDGET_CREATE_KIND);
		await expect(raiseEnvelope("wf-1", 20, { approvalId: wrongKind }, approvals, dir)).rejects.toThrow();
		const read = await showEnvelope("wf-1", dir);
		expect(read.state === "known" && read.envelope).toMatchObject({ ceiling: 10, revision: 1 });
	});

	test("approved raise bumps revision by exactly one; the approval is spent once", async () => {
		await createEnvelope(spec, { approvalId: grant(BUDGET_CREATE_KIND) }, approvals, session, dir);
		const approvalId = grant(BUDGET_RAISE_KIND);
		const raised = await raiseEnvelope("wf-1", 20, { approvalId }, approvals, dir);
		expect(raised).toMatchObject({ ceiling: 20, revision: 2, approvedBy: approvalId });
		await expect(raiseEnvelope("wf-1", 30, { approvalId }, approvals, dir)).rejects.toThrow("no granted approval");
	});

	test("close blocks new admission", async () => {
		await createEnvelope(spec, { approvalId: grant(BUDGET_CREATE_KIND) }, approvals, session, dir);
		expect(isAdmissionOpen(await showEnvelope("wf-1", dir))).toBe(true);
		await closeEnvelope("wf-1", dir);
		expect(isAdmissionOpen(await showEnvelope("wf-1", dir))).toBe(false);
		expect(isAdmissionOpen(await showEnvelope("wf-missing", dir))).toBe(false);
	});
});
