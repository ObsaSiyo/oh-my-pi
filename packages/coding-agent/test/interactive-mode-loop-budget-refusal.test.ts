import { expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CostCapError, type CostCapRefusal } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createModeHarness } from "./helpers/tcodingagen19";

it("ends an armed loop with reason budget when the workflow gate refuses its request", async () => {
	const refusal: CostCapRefusal = {
		spent: 0.3,
		cap: 0.37,
		gate: "workflow-envelope",
		message:
			"Budget gate workflow-envelope refused the request for workflow wf: reserving 0.34 usd exceeds the admissible 0.05",
	};
	const ref: { session?: AgentSession } = {};
	const { mode, session, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: {
			getApiKey: () => "test-key",
			convertToLlm,
			// What the session's guarded stream function does when the gate refuses a request.
			streamFn: () => {
				ref.session?.reportCostCapRefusal(refusal);
				return Promise.reject(new CostCapError(refusal));
			},
		},
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		}),
	});
	ref.session = session;
	const disable = vi.spyOn(mode, "disableLoopMode");
	try {
		await mode.init({ suppressWelcomeIntro: true });
		mode.loopModeEnabled = true;
		mode.loopPrompt = "keep going";
		await session.prompt("keep going").catch(() => {});
		await session.waitForIdle();
		expect(disable).toHaveBeenCalledWith(expect.stringContaining("Loop stopped, not completed"), "budget");
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopModePaused).toBe(false);
	} finally {
		mode.disableLoopMode();
		await h.dispose();
	}
});
