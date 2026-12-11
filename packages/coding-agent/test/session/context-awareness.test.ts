import { describe, expect, it } from "bun:test";
import {
	continuityAfterSwitch,
	decideContext,
	planMaintenance,
	projectNextTurn,
} from "@oh-my-pi/pi-coding-agent/session/context-awareness";

const base = { measured: true, contextWindow: 1000, nextInputTokens: 50, maxOutput: 100 };
const order = ["remote", "snapcompact", "handoff", "soft"] as const;
const policy = { methodOrder: order, notesRolloverUsable: true, nativeReplayCompatible: true };

describe("projectNextTurn", () => {
	it("proceeds without maintenance when a measured context fits", () => {
		const { fit, plan } = decideContext({ ...base, tokens: 300 }, policy);
		expect(fit).toMatchObject({ fits: true, occupancy: "measured", headroom: 550 });
		expect(plan.action).toBe("none");
	});

	it("reports image and opaque-replay occupancy as an estimate, not a fit, near the window", () => {
		const fit = projectNextTurn({ ...base, tokens: 700, images: true, opaque: true });
		expect(fit).toMatchObject({ fits: null, occupancy: "estimated", uncertainty: ["images", "opaque-replay"] });
		expect(projectNextTurn({ ...base, tokens: 900, images: true }).fits).toBe(false);
	});

	it("reports unknown occupancy without inventing a fit", () => {
		const { fit, plan } = decideContext({ ...base, tokens: undefined }, policy);
		expect(fit).toMatchObject({ fits: null, occupancy: "unknown", headroom: null });
		expect(plan.action).toBe("none");
	});
});

describe("planMaintenance", () => {
	const over = projectNextTurn({ ...base, tokens: 900 });

	it("follows the installed method order and discloses what the action does", () => {
		expect(planMaintenance({ fit: over, ...policy })).toMatchObject({
			action: "compact",
			method: "remote",
			requiresApproval: true,
			disclosure: { sendsTranscript: true, recoverable: false },
		});
		const local = planMaintenance({ fit: over, ...policy, methodOrder: ["shake"] });
		expect(local.disclosure).toMatchObject({ sendsTranscript: false, recoverable: true });
	});

	it("never picks notes-backed rollover without its tools, nor native compaction an incompatible reader cannot replay", () => {
		const plan = planMaintenance({
			fit: over,
			...policy,
			methodOrder: ["remote", "handoff", "soft"],
			notesRolloverUsable: false,
			nativeReplayCompatible: false,
		});
		expect(plan.method).toBe("soft");
	});

	it("stops recoverably instead of resetting when every method was tried without progress", () => {
		const plan = planMaintenance({ fit: over, ...policy, tried: order });
		expect(plan).toMatchObject({ action: "stop", recoverable: true });
		expect(plan.method).toBeUndefined();
	});

	it("re-decides from current facts, so a due scheduled turn sees its own context", () => {
		expect(decideContext({ ...base, tokens: 300 }, policy).plan.action).toBe("none");
		expect(decideContext({ ...base, tokens: 950 }, policy).plan.action).toBe("compact");
	});
});

describe("continuityAfterSwitch", () => {
	it("does not pretend an opaque native payload is readable by another provider", () => {
		expect(continuityAfterSwitch({ hasNativeCompaction: true, targetCanReplayNative: false, historyFitsTarget: false }).status).toBe("unreadable");
		expect(continuityAfterSwitch({ hasNativeCompaction: true, targetCanReplayNative: false, historyFitsTarget: true }).status).toBe("summary-only");
		expect(continuityAfterSwitch({ hasNativeCompaction: true, targetCanReplayNative: true, historyFitsTarget: false }).status).toBe("native");
	});
});
