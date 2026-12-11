import { describe, expect, it } from "bun:test";
import { ApprovalRegistry, createControlObservation } from "../src/automation/observe-control";
import type { ObservationContext } from "../src/automation/observe-context";
import { ObservationJournal } from "../src/automation/observation";
import type { AgentSession } from "../src/session/agent-session";

function setup(session: Partial<AgentSession> = {}) {
	const journal = new ObservationJournal("s1", { dir: null });
	const approvals = new ApprovalRegistry(journal, () => 1_000);
	const ctx: ObservationContext = {
		journal,
		session: () => session as AgentSession,
		sessionId: () => "s1",
		approve: async () => "ok",
	};
	return { journal, approvals, module: createControlObservation(ctx, approvals) };
}

async function drain(journal: ObservationJournal) {
	const result = await journal.events(0, 100, 0);
	if (result.kind !== "events") throw new Error("expired");
	return result.events;
}

describe("control observation", () => {
	it("records approvals from open to resolve and journals both ends", async () => {
		const { journal, approvals, module } = setup();
		const id = approvals.open("prompt", "Run prompt?", "x".repeat(5_000), 30_000);
		expect(module.status?.()).toEqual({ approvals: [expect.objectContaining({ approvalId: id, state: "pending" })] });
		approvals.resolve(id, "denied");
		expect(module.status?.()).toEqual({ approvals: [] });
		const listed = await module.ops.approvals.handler({});
		expect(listed).toEqual({
			ok: true,
			value: { approvals: [expect.objectContaining({ approvalId: id, kind: "prompt", state: "denied" })] },
		});
		const events = await drain(journal);
		const open = events.find(e => e.type === "approval_open");
		const end = events.find(e => e.type === "approval_end");
		expect(open?.lifecycle).toEqual({ key: `approval:${id}`, state: "open" });
		expect(open?.data).toMatchObject({ effectTruncated: true, effectLength: 5_000 });
		expect(end?.lifecycle).toEqual({ key: `approval:${id}`, state: "closed" });
		expect(end?.data).toMatchObject({ state: "denied" });
	});

	it("keeps only the last 20 resolved approvals", () => {
		const { approvals } = setup();
		for (let i = 0; i < 25; i++) approvals.resolve(approvals.open("k", `t${i}`, "e", 1), "approved");
		const list = approvals.list();
		expect(list).toHaveLength(20);
		expect(list[0].title).toBe("t5");
	});

	it("aborts the live run and journals the cancel", async () => {
		let aborted = 0;
		const session = { isStreaming: true, abort: async () => void aborted++ } as unknown as AgentSession;
		const { journal, module } = setup(session);
		expect(await module.ops.abort.handler({})).toEqual({ ok: true, value: { aborted: true, wasStreaming: true } });
		expect(aborted).toBe(1);
		expect((await drain(journal)).some(e => e.type === "cancel")).toBe(true);
		expect(module.ops.abort.session).toBe(true);
	});

	it("reports unknown subagents as not_found", async () => {
		const { module } = setup({ getAgentId: () => "Main" } as Partial<AgentSession>);
		const result = await module.ops.cancel_subagent.handler({ subagentId: "nope-404" });
		expect(result).toMatchObject({ ok: false, error: "not_found" });
	});
});
