import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { type AdmissionContext, evaluateAdmission } from "@oh-my-pi/pi-coding-agent/budget/admission";
import * as envelopeStore from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { type WorkflowEnvelope, writeEnvelope } from "@oh-my-pi/pi-coding-agent/budget/envelope-store";
import { type BudgetEvent, onBudgetEvent } from "@oh-my-pi/pi-coding-agent/budget/events";
import { BudgetLedger } from "@oh-my-pi/pi-coding-agent/budget/ledger";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { useModeHarness } from "../helpers/tcodingagen19";

const WORKFLOW = "wf-admission";
const NOW = 1_800_000_000_000;

function envelope(status: WorkflowEnvelope["status"] = "active", ceiling = 10): WorkflowEnvelope {
	return {
		workflowId: WORKFLOW,
		owner: "owner",
		scope: "workflow",
		unit: "usd",
		horizon: { start: new Date(NOW).toISOString() },
		ceiling,
		revision: 1,
		allowedEffects: [],
		approvedAt: new Date(NOW).toISOString(),
		approvedBy: "owner",
		status,
	};
}

function quotaReport(fetchedAt: number): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt,
		limits: [
			{
				id: "5h",
				label: "5 Hour",
				scope: { provider: "anthropic" },
				window: { id: "5h", label: "5 Hour", resetsAt: NOW + 60_000 },
				amount: { usedFraction: 1, unit: "percent" },
			},
		],
	};
}

describe("evaluateAdmission", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-admission-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	/** Every gate refuses; dropping gates one by one must reveal them in the fixed order. */
	async function allRefusing(): Promise<AdmissionContext> {
		await writeEnvelope(envelope("exhausted"), dir);
		return {
			now: NOW,
			quota: { provider: "anthropic", reports: [quotaReport(NOW)] },
			costGate: { check: () => ({ spent: 2, cap: 1, message: "Cost cap reached" }) },
			workflowId: WORKFLOW,
			budgetsDir: dir,
			goal: { tokenBudget: 100, tokensUsed: 100 } as AdmissionContext["goal"],
			turnsRemaining: 0,
			deadlineAt: NOW,
		};
	}

	it("lets the first refusing gate win and names it", async () => {
		const ctx = await allRefusing();
		const order: string[] = [];
		const keys = ["quota", "costGate", "workflowId", "goal", "turnsRemaining", "deadlineAt"] as const;
		for (const key of keys) {
			const result = await evaluateAdmission(ctx);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				order.push(result.gate);
				expect(result.reason).toStartWith(`${result.gate}:`);
			}
			delete ctx[key];
		}
		expect(order).toEqual([
			"provider-quota",
			"session.maxCost",
			"workflow-envelope",
			"goal-token-budget",
			"turn-cap",
			"max-time",
		]);
		expect(await evaluateAdmission(ctx)).toEqual({ ok: true });
	});

	it("skips stale quota data but blocks on an unknown envelope", async () => {
		const stale = await evaluateAdmission({
			now: NOW,
			quota: { provider: "anthropic", reports: [quotaReport(NOW - 60 * 60_000)] },
		});
		expect(stale).toEqual({ ok: true });
		const unknown = await evaluateAdmission({ now: NOW, workflowId: "wf-unset", budgetsDir: dir });
		expect(unknown).toMatchObject({ ok: false, gate: "workflow-envelope" });
	});

	it("refuses an active envelope whose ledger leaves no admissible balance", async () => {
		await writeEnvelope(envelope("active", 1), dir);
		const ledger = new BudgetLedger(WORKFLOW, dir);
		await ledger.append({ kind: "reserve", operationId: "op", amount: 1, at: "t", revision: 1 });
		expect(await evaluateAdmission({ workflowId: WORKFLOW, budgetsDir: dir })).toMatchObject({
			ok: false,
			gate: "workflow-envelope",
		});
	});
});

/** Polls `done` on real timers; fails after two seconds. */
async function until(done: () => boolean): Promise<void> {
	for (let waited = 0; !done(); waited += 10) {
		if (waited > 2_000) throw new Error("condition not reached");
		await Bun.sleep(10);
	}
}

describe("exhausted envelope stops automated turns", () => {
	const harness = useModeHarness({}, "all");
	const dropped: DroppedPrompt[] = [];
	const events: BudgetEvent[] = [];
	let detach: (() => void) | undefined;

	beforeEach(() => {
		dropped.length = 0;
		events.length = 0;
		harness.session.sessionManager.linkWorkflow(WORKFLOW);
		vi.spyOn(envelopeStore, "readEnvelope").mockResolvedValue({
			state: "known",
			envelope: envelope("exhausted"),
		});
		harness.session.setPromptDropped(prompt => dropped.push(prompt));
		detach = onBudgetEvent(event => events.push(event));
	});
	afterEach(() => {
		detach?.();
		harness.session.scheduledPrompts.stop();
	});

	it("drops a due scheduled prompt without retrying or completing it", async () => {
		const scheduler = harness.session.scheduledPrompts;
		const outcomes: string[] = [];
		scheduler.onEvent(event => outcomes.push(event.kind === "dropped" ? `dropped:${event.reason}` : event.kind));
		const prompt = vi.spyOn(harness.session, "prompt");
		scheduler.add("nightly report", Date.now() - 1);
		scheduler.start();
		await until(() => outcomes.length === 2);
		expect(outcomes).toEqual(["added", "dropped:refused"]);
		expect(scheduler.prompts).toEqual([]);
		expect(prompt).not.toHaveBeenCalled();
		expect(dropped).toEqual([
			{
				text: "nightly report",
				reason: expect.stringContaining("workflow-envelope: envelope wf-admission is exhausted"),
			},
		]);
		expect(events).toEqual([
			expect.objectContaining({ kind: "budget_refused", gate: "workflow-envelope", workflowId: WORKFLOW }),
		]);
	});

	it("stops a loop replay without submitting or counting an iteration", async () => {
		const { mode } = harness;
		const status = vi.spyOn(mode, "showStatus");
		mode.loopModeEnabled = true;
		mode.loopPrompt = "check progress";
		mode.loopLimit = { kind: "iterations", initial: 3, remaining: 3 };
		const submitted: string[] = [];
		const input = mode.getUserInput();
		void input.then(value => submitted.push(value.text));
		await until(() => !mode.loopModeEnabled);
		expect(submitted).toEqual([]);
		expect(status).toHaveBeenCalledWith(expect.stringContaining("Loop stopped, not completed: workflow-envelope:"));
		expect(dropped).toEqual([
			{ text: "check progress", reason: expect.stringContaining("Loop replay was not sent") },
		]);
		expect(events).toEqual([expect.objectContaining({ kind: "budget_refused", gate: "workflow-envelope" })]);
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await input;
	});
});
