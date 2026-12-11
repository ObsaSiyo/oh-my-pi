import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-catalog";
import { frugalConfigText, pickFrugalModel, subagentRefusal } from "../../src/budget/frugal";
import type { WorkflowEnvelope } from "../../src/budget/envelope-store";

const m = (id: string, input: number, output: number, extra: Partial<Model<Api>> = {}) =>
	({ id, provider: "p", cost: { input, output, cacheRead: 0, cacheWrite: 0 }, ...extra }) as unknown as Model<Api>;
const env = (extra: Partial<WorkflowEnvelope> = {}) => ({ workflowId: "w", ...extra }) as WorkflowEnvelope;

describe("frugal selection", () => {
	it("picks the cheapest tool-capable chat model", () => {
		const pick = pickFrugalModel([
			m("big", 15, 75),
			m("mid", 3, 15),
			m("free", 0, 0),
			m("notools", 0.1, 0.1, { supportsTools: false }),
		]);
		expect(pick?.model.id).toBe("mid");
	});
	it("refuses subagents when balance is below the frugal floor or maxSubagents is reached", () => {
		const snap = { ceiling: 10, remaining: 0.8, unit: "usd" as const };
		expect(subagentRefusal(env(), snap, 0)).toContain("below");
		expect(subagentRefusal(env(), { ...snap, remaining: 5 }, 0)).toBeUndefined();
		expect(subagentRefusal(env({ maxSubagents: 1 }), { ...snap, remaining: 5 }, 1)).toContain("at most 1 subagent");
		expect(subagentRefusal(env({ policy: "standard" }), snap, 3)).toBeUndefined();
	});
	it("renders an overlay putting every role on the cheapest model, unless the owner chose", () => {
		const models = [m("big", 15, 75), m("cheap", 1, 2)];
		const cfg = JSON.parse(frugalConfigText(models)!) as { modelRoles: Record<string, string> };
		expect(cfg.modelRoles.default).toBe("p/cheap");
		expect(cfg.modelRoles.task).toBe("p/cheap");
		expect(frugalConfigText(models, { explicitModel: true })).toBeUndefined();
		expect(frugalConfigText(models, { explicitRoles: true })).toBeUndefined();
		expect(frugalConfigText(models, { policy: "standard" })).toBeUndefined();
	});
});
