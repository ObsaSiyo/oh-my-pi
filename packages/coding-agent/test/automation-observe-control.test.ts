import { afterEach, describe, expect, it } from "bun:test";
import { ApprovalRegistry, createControlObservation } from "../src/automation/observe-control";
import type { ObservationContext } from "../src/automation/observe-context";
import { ObservationJournal } from "../src/automation/observation";
import type { AgentSession } from "../src/session/agent-session";
import { AgentRegistry } from "../src/registry/agent-registry";

afterEach(() => AgentRegistry.resetGlobalForTests());

function setup(session: Partial<AgentSession> = {}, interrupt?: ObservationContext["interrupt"]) {
	const journal = new ObservationJournal("s1", { dir: null });
	const approvals = new ApprovalRegistry(journal, () => 1_000);
	const ctx: ObservationContext = {
		journal,
		session: () => session as AgentSession,
		sessionId: () => "s1",
		approve: async () => "ok",
		interrupt: interrupt ?? (async () => ({ wasStreaming: false, stopped: [] })),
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

	it("stops the run through the host interrupt, which also halts goal and loop replay", async () => {
		let interrupts = 0;
		const { journal, module } = setup({}, async () => {
			interrupts++;
			return { wasStreaming: true, stopped: ["goal_continuation", "loop"] };
		});
		expect(await module.ops.abort.handler({})).toEqual({
			ok: true,
			value: { aborted: true, wasStreaming: true, stopped: ["goal_continuation", "loop"] },
		});
		expect(interrupts).toBe(1);
		const cancel = (await drain(journal)).find(e => e.type === "cancel");
		expect(cancel?.data).toMatchObject({ target: "run", stopped: ["goal_continuation", "loop"] });
		expect(module.ops.abort.session).toBe(true);
	});

	it("records an answered dialog distinctly from an approval", () => {
		const { approvals } = setup();
		const id = approvals.open("dialog:select", "Pick a model", "a\nb", 0);
		approvals.resolve(id, "answered");
		expect(approvals.list()).toEqual([
			expect.objectContaining({ approvalId: id, kind: "dialog:select", state: "answered" }),
		]);
	});

	it("reports unknown subagents as not_found", async () => {
		const { module } = setup({ getAgentId: () => "Main" } as Partial<AgentSession>);
		const result = await module.ops.cancel_subagent.handler({ subagentId: "nope-404" });
		expect(result).toMatchObject({ ok: false, error: "not_found" });
	});

	it("bounds the cancel message journalled for a subagent", async () => {
		const huge = "e".repeat(100_000);
		AgentRegistry.global().register({
			id: "sub1",
			displayName: "sub1",
			kind: "sub",
			parentId: "Main",
			status: "running",
			session: {
				abort: async () => {
					throw new Error(huge);
				},
			} as unknown as AgentSession,
		});
		const { journal, module } = setup({ getAgentId: () => "Main" } as Partial<AgentSession>);
		await module.ops.cancel_subagent.handler({ subagentId: "sub1" });
		const cancel = (await drain(journal)).find(event => event.type === "cancel");
		expect(cancel).toBeDefined();
		expect(JSON.stringify(cancel?.data).length).toBeLessThan(10_000);
	});

	it("bounds the cancel message returned for a subagent", async () => {
		const huge = "r".repeat(100_000);
		AgentRegistry.global().register({
			id: "sub2",
			displayName: "sub2",
			kind: "sub",
			parentId: "Main",
			status: "running",
			session: {
				abort: async () => {
					throw new Error(huge);
				},
			} as unknown as AgentSession,
		});
		const { module } = setup({ getAgentId: () => "Main" } as Partial<AgentSession>);
		const result = await module.ops.cancel_subagent.handler({ subagentId: "sub2" });
		expect(result).toMatchObject({ ok: true, value: { messageTruncated: true } });
		const value = result.ok ? JSON.stringify(result.value) : "";
		expect(value.length).toBeLessThan(10_000);
		expect(value).toContain('"messageLength":');
	});
});
