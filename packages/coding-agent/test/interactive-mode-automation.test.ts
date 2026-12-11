import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as automationHost from "@oh-my-pi/pi-coding-agent/automation/host";
import type { AutomationHost } from "@oh-my-pi/pi-coding-agent/automation/host";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode automation endpoint", () => {
	const harness = useModeHarness();
	const dirs: string[] = [];

	afterEach(() => {
		harness.mode.setAutomationEndpointEnabled(false);
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Turns the endpoint on against a private discovery dir; returns the host it started. */
	function enableEndpoint(): AutomationHost {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-im-automation-"));
		dirs.push(dir);
		const real = automationHost.startAutomationHost;
		let started: AutomationHost | undefined;
		vi.spyOn(automationHost, "startAutomationHost").mockImplementation(adapter => {
			started = real({ ...adapter, endpointOptions: { dir }, journalOptions: { dir: null } });
			return started;
		});
		harness.mode.setAutomationEndpointEnabled(true);
		if (!started) throw new Error("endpoint did not start");
		return started;
	}

	it("closes an open endpoint confirmation and refuses it when the endpoint is turned off", async () => {
		const opened = Promise.withResolvers<AbortSignal | undefined>();
		const answer = Promise.withResolvers<boolean>();
		vi.spyOn(ExtensionUiController.prototype, "showHookConfirm").mockImplementation((_title, _message, options) => {
			opened.resolve(options?.signal);
			options?.signal?.addEventListener("abort", () => answer.resolve(false));
			return answer.promise;
		});
		const host = enableEndpoint();
		const started = host.controller.startLoop("again", { kind: "iterations", iterations: 2 }, undefined);
		const signal = await opened.promise;

		harness.mode.setAutomationEndpointEnabled(false);

		expect(signal?.aborted).toBe(true);
		// The person answering yes after `/automation off` must not start the loop.
		answer.resolve(true);
		expect(await started).toMatchObject({ ok: false, error: "stale_session" });
		expect(harness.mode.loopModeEnabled).toBe(false);
	});

	it("refuses a goal resume when plan mode began while its confirmation was open", async () => {
		const now = Date.now();
		harness.session.setGoalModeState({
			enabled: false,
			mode: "active",
			goal: {
				id: "g1",
				objective: "ship it",
				status: "paused",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
		const opened = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<boolean>();
		vi.spyOn(ExtensionUiController.prototype, "showHookConfirm").mockImplementation(() => {
			opened.resolve();
			return answer.promise;
		});
		const host = enableEndpoint();
		const resumed = host.controller.resumeGoal();
		await opened.promise;
		harness.mode.planModeEnabled = true;
		answer.resolve(true);
		expect(await resumed).toMatchObject({ ok: false, error: "unavailable" });
		expect(harness.mode.goalModeEnabled).toBe(false);
	});

	it("journals loop start, pause, resume and end as loop events", async () => {
		const host = enableEndpoint();
		const { mode } = harness;
		await mode.handleLoopCommand("3");
		mode.setLoopPrompt("repeat this");
		mode.pauseLoop();
		mode.setLoopPrompt("resume this");
		mode.disableLoopMode();
		const result = await host.controller.observe!.events.handler({ after: 0 });
		if (!result.ok) throw new Error(result.message);
		const events = (result.value as { events: { type: string; data: unknown }[] }).events;
		expect(events.filter(event => event.type === "loop").map(event => event.data)).toEqual([
			{ state: "started", remaining: 3 },
			{ state: "paused", remaining: 3 },
			{ state: "resumed", remaining: 3 },
			{ state: "ended", reason: "stopped", message: "Loop mode disabled.", remaining: 3 },
		]);
	});
});
