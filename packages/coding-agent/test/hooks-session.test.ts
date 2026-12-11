import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { extensionEventFromSessionEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/lifecycle-mirror";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Effort } from "@oh-my-pi/pi-ai";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostGate, type CostWarningInfo } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

describe("session event → extension hook mapping", () => {
	it("maps queue_update, thinking_level_changed and irc_message", () => {
		expect(
			extensionEventFromSessionEvent({ type: "queue_update", steering: ["a"], followUp: ["b"], liveSteered: 1 }, 0),
		).toEqual({ type: "queue_update", steering: ["a"], followUp: ["b"], liveSteered: 1 });
		expect(extensionEventFromSessionEvent({ type: "thinking_level_changed", thinkingLevel: Effort.High }, 0)).toEqual(
			{
				type: "thinking_level_changed",
				level: "high",
			},
		);
		expect(
			extensionEventFromSessionEvent(
				{
					type: "irc_message",
					message: {
						role: "custom",
						customType: "irc",
						content: "x",
						display: true,
						details: { from: "Peer", to: "Main", message: "hello" },
						timestamp: 1,
					},
				},
				0,
			),
		).toEqual({ type: "irc_message", from: "Peer", to: "Main", text: "hello" });
	});

	it("fills model_changed from the session model and skips it when unknown", () => {
		expect(
			extensionEventFromSessionEvent({ type: "model_changed" }, 0, { model: { provider: "anthropic", id: "m" } }),
		).toEqual({ type: "model_changed", provider: "anthropic", model: "m" });
		expect(extensionEventFromSessionEvent({ type: "model_changed" }, 0)).toBeNull();
	});
});

describe("cost gate warning", () => {
	it("reports the crossing once with its figures", () => {
		const infos: CostWarningInfo[] = [];
		const gate = new CostGate(Settings.isolated({ "session.warnCost": 1, "session.maxCost": 5 }), 0, (_m, info) =>
			infos.push(info),
		);
		gate.record(0.6);
		gate.record(0.6);
		gate.record(0.6);
		expect(infos).toHaveLength(1);
		expect(infos[0]).toMatchObject({ warnUsd: 1, maxUsd: 5 });
		expect(infos[0].spentUsd).toBeCloseTo(1.2);
	});
});

describe("AgentSession hook emits", () => {
	let dir: TempDir | undefined;
	let session: AgentSession | undefined;
	let auth: AuthStorage | undefined;
	afterEach(async () => {
		await session?.dispose();
		auth?.close();
		dir?.removeSync();
	});

	let handlers = true;
	async function create(settings: Record<string, unknown> = {}, costGate?: CostGate) {
		handlers = true;
		dir = TempDir.createSync("pi-hooks-session-");
		auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		const events: ExtensionEvent[] = [];
		const runner = {
			hasHandlers: () => handlers,
			emit: async (event: ExtensionEvent) => {
				events.push(event);
				return undefined;
			},
		};
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
			modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
			extensionRunner: runner as unknown as ExtensionRunner,
			costGate,
		});
		return { session, events };
	}

	it("emits todos_changed only when phases actually change", async () => {
		const { session, events } = await create();
		const phases = [{ name: "Work", tasks: [{ content: "a", status: "pending" as const }] }];
		session.setTodoPhases(phases as never);
		session.setTodoPhases(phases as never);
		const todoEvents = events.filter(e => e.type === "todos_changed");
		expect(todoEvents).toHaveLength(1);
		expect(todoEvents[0]).toMatchObject({ previous: [], phases });
	});

	it("gives a late todos_changed handler the real previous list", async () => {
		const { session, events } = await create();
		handlers = false;
		const first = [{ name: "Work", tasks: [{ content: "a", status: "pending" as const }] }];
		const second = [{ name: "Work", tasks: [{ content: "a", status: "completed" as const }] }];
		session.setTodoPhases(first as never);
		handlers = true;
		session.setTodoPhases(second as never);
		const todoEvents = events.filter(e => e.type === "todos_changed");
		expect(todoEvents).toHaveLength(1);
		expect(todoEvents[0]).toMatchObject({ previous: first, phases: second });
	});

	it("delivers the shared gate's cost_warning to a subagent session ", async () => {
		const warned: CostWarningInfo[] = [];
		const gate = new CostGate(Settings.isolated({ "session.warnCost": 1 }), 0, (_m, info) => warned.push(info));
		const { events } = await create({}, gate);
		gate.record(1.5);
		expect(warned).toHaveLength(1);
		expect(events.filter(e => e.type === "cost_warning")).toEqual([
			{ type: "cost_warning", spentUsd: 1.5, warnUsd: 1 },
		]);
	});

	it("emits cost_warning once per crossing and cost_cap_refused on a refusal", async () => {
		const { session, events } = await create({ "session.warnCost": 1, "session.maxCost": 2 });
		session.costGate.record(1.5);
		session.costGate.record(1);
		expect(events.filter(e => e.type === "cost_warning")).toEqual([
			{ type: "cost_warning", spentUsd: 1.5, warnUsd: 1, maxUsd: 2 },
		]);
		session.reportCostCapRefusal({ spent: 2.5, cap: 2, message: "capped" });
		expect(events.filter(e => e.type === "cost_cap_refused")).toEqual([
			{ type: "cost_cap_refused", gate: "session.maxCost", reason: "capped", spentUsd: 2.5, maxUsd: 2 },
		]);
	});
});
