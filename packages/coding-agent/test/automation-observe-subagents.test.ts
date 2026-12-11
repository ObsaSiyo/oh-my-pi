import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ObservationJournal } from "@oh-my-pi/pi-coding-agent/automation/observation";
import type { ObservationContext } from "@oh-my-pi/pi-coding-agent/automation/observe-context";
import {
	createSubagentsObservation,
	SUBAGENT_PROGRESS_INTERVAL_MS,
} from "@oh-my-pi/pi-coding-agent/automation/observe-subagents";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const ROOT_ID = "root-session";
let dir: string;
let bus: EventBus;
let observers: SessionObserverRegistry;
let events: Array<{ type: string; data: unknown; ids: unknown; lifecycle: unknown }>;
let ctx: ObservationContext;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "observe-subagents-"));
	AgentRegistry.resetGlobalForTests();
	bus = new EventBus();
	observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(bus, bus);
	events = [];
	const session = {
		subagentObservers: observers,
		sessionFile: path.join(dir, "root.jsonl"),
		sessionManager: { getSessionId: () => ROOT_ID },
	} as unknown as AgentSession;
	ctx = {
		journal: {
			emit: (type: string, data: unknown, ids: unknown, lifecycle: unknown) =>
				events.push({ type, data, ids, lifecycle }),
		} as unknown as ObservationJournal,
		session: () => session,
		sessionId: () => ROOT_ID,
		approve: async () => "ok",
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
	};
});

afterEach(() => {
	observers.dispose();
	AgentRegistry.resetGlobalForTests();
	removeSyncWithRetries(dir);
});

function register(id: string, parentId: string, rootSessionId = ROOT_ID): string {
	const sessionFile = path.join(dir, `${id}.jsonl`);
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId,
		session: null,
		sessionFile,
		status: "running",
		history: { rootSessionId, directCost: 0.5 },
	});
	return sessionFile;
}

function lifecycle(id: string, status: SubagentLifecyclePayload["status"], sessionFile?: string): void {
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id,
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status,
		sessionFile,
	} satisfies SubagentLifecyclePayload);
}

function progress(id: string, toolCount: number): void {
	bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		task: "Do work",
		progress: {
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: "Do work",
			recentTools: [],
			recentOutput: ["line"],
			toolCount,
			requests: 1,
			tokens: 10,
			cost: 0.1,
			durationMs: 5,
		},
	});
}

async function call(op: string, args: Record<string, unknown> = {}) {
	return await createSubagentsObservation(ctx).ops[op]!.handler(args);
}

describe("subagents observation", () => {
	test("lists nested and finished subagents of this session only", async () => {
		const parentFile = register("Anna", "Main");
		register("Anna.Bob", "Anna");
		register("Other", "Main", "another-session");
		lifecycle("Anna", "started", parentFile);
		lifecycle("Anna.Bob", "started");
		progress("Anna.Bob", 3);
		lifecycle("Anna.Bob", "completed");

		const result = await call("subagents");
		if (!result.ok) throw new Error(result.message);
		const { subagents, truncated } = result.value as {
			subagents: Array<{ id: string; parentId?: string; status: string; cost?: number; links: unknown }>;
			truncated: boolean;
		};
		expect(truncated).toBe(false);
		expect(subagents.map(row => [row.id, row.parentId, row.status])).toEqual([
			["Anna", "Main", "running"],
			["Anna.Bob", "Anna", "completed"],
		]);
		expect(subagents[1]!.cost).toBe(0.1);
		expect(subagents[0]!.links).toEqual({ agent: "agent://Anna", history: "history://Anna" });
	});

	test("counts and prices a running subagent from its live session when no observer tracks it", async () => {
		const usage = { cost: 0.99, subagentCost: 0.2, input: 4000, output: 500, cacheWrite: 0, subagentTokens: 1500 };
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "Main",
			session: { getSessionStats: () => ({}), sessionManager: { getUsageStatistics: () => usage } } as never,
			sessionFile: path.join(dir, "Worker.jsonl"),
			status: "running",
			history: { rootSessionId: ROOT_ID },
		});
		const module = createSubagentsObservation(ctx);
		expect(module.status?.()).toEqual({ subagentsRunning: 1 });
		const result = await module.ops.subagents!.handler({});
		if (!result.ok) throw new Error(result.message);
		const [row] = (result.value as { subagents: Array<{ status: string; tokens?: number; cost?: number }> })
			.subagents;
		// Own spend only: the task results it holds are its children's rows.
		expect(row).toMatchObject({ status: "running", tokens: 3000 });
		expect(row!.cost).toBeCloseTo(0.79, 6);
	});

	test("pages a finished subagent's transcript and refuses one it does not own", async () => {
		const file = register("Anna", "Main");
		register("Other", "Main", "another-session");
		const line = (text: string) =>
			`${JSON.stringify({ type: "message", id: text, parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: text, timestamp: 0 } })}\n`;
		fs.writeFileSync(file, line("one"));
		AgentRegistry.global().setStatus("Anna", "idle");

		const first = await call("subagent_messages", { subagentId: "Anna" });
		if (!first.ok) throw new Error(first.message);
		const page = first.value as { messages: unknown[]; nextByte: number; more: boolean };
		expect(page.messages).toHaveLength(1);
		expect(page.more).toBe(false);

		fs.appendFileSync(file, line("two"));
		const second = await call("subagent_messages", { subagentId: "Anna", fromByte: page.nextByte });
		if (!second.ok) throw new Error(second.message);
		const next = second.value as { messages: Array<{ content: string }> };
		expect(next.messages.map(m => m.content)).toEqual(["two"]);

		const refused = await call("subagent_messages", { subagentId: "Other" });
		expect(refused).toMatchObject({ ok: false, error: "not_found" });
	});

	test("emits start, coalesced progress and end", async () => {
		register("Anna", "Main");
		vi.useFakeTimers();
		const detach = createSubagentsObservation(ctx).attach();
		try {
			lifecycle("Anna", "started");
			for (let i = 1; i <= 5; i++) progress("Anna", i);
			expect(events.map(event => event.type)).toEqual(["subagent_start"]);
			vi.advanceTimersByTime(SUBAGENT_PROGRESS_INTERVAL_MS);
			expect(events.map(event => event.type)).toEqual(["subagent_start", "subagent_progress"]);
			expect(events[1]).toMatchObject({ data: { toolCount: 5 }, ids: { subagentId: "Anna", parentId: "Main" } });
			lifecycle("Anna", "completed");
			expect(events.at(-1)).toMatchObject({
				type: "subagent_end",
				lifecycle: { key: "subagent:Anna", state: "closed" },
			});
			expect(events[0]!.lifecycle).toEqual({ key: "subagent:Anna", state: "open" });
		} finally {
			detach();
			vi.useRealTimers();
		}
	});
});

describe("trace across the subagent tree", () => {
	test("reads each live subagent's own request monitor and counts finished ones", async () => {
		const { RequestMonitor } = await import("@oh-my-pi/pi-coding-agent/session/request-trace");
		const { createTraceLogsObservation } = await import("@oh-my-pi/pi-coding-agent/automation/observe-trace-logs");
		const childRequests = new RequestMonitor();
		register("Live", "Main");
		register("Done", "Main");
		const live = AgentRegistry.global().get("Live");
		if (!live) throw new Error("missing ref");
		AgentRegistry.global().register({ ...live, session: { requests: childRequests } as unknown as AgentSession });
		const rootRequests = new RequestMonitor();
		const session = { ...ctx.session(), requests: rootRequests } as unknown as AgentSession;
		const module = createTraceLogsObservation({ ...ctx, session: () => session });
		const result = await module.ops.trace.handler({});
		expect(result).toMatchObject({
			ok: true,
			value: { subagents: [{ subagentId: "Live", traces: [] }], subagentsWithoutLiveSession: 1 },
		});
	});
});
