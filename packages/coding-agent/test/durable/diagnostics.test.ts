import { describe, expect, it } from "bun:test";
import {
	diagnose,
	endsWithQuestion,
	openTool,
	runStartIndex,
	skillsRead,
	specsTouched,
} from "../../src/durable/diagnostics";
import type { BotEvent } from "../../src/durable/types";

const MIN = 60_000;
const NOW = 100 * MIN;
const ev = (type: string, ts: number, data: Record<string, unknown> = {}, callId?: string): BotEvent =>
	({ ts, botId: "bot-a", type, data, ...(callId ? { ids: { toolCallId: callId } } : {}) }) as BotEvent;
const bash = (id: string, cmd: string, ts: number, status = "completed", output = "") => [
	ev("tool_start", ts, { name: "bash", args: { text: JSON.stringify({ command: cmd }) } }, id),
	ev("tool_end", ts + 1000, { name: "bash", status, output: { text: output } }, id),
];
const base = (events: BotEvent[], extra: Partial<Parameters<typeof diagnose>[0]> = {}) =>
	diagnose({ events, now: NOW, state: "running", running: true, requiredSkills: [], ...extra });
const start = ev("run_start", NOW - 30 * MIN);

describe("bot warnings", () => {
	it("flags a child running an older build than the installed one", () => {
		expect(base([start, ev("message", NOW - 1)], { childBuild: "1:1", installedBuild: "1:2" })).toEqual([
			"old build",
		]);
		expect(base([start, ev("message", NOW - 1)], { childBuild: "1:2", installedBuild: "1:2" })).toEqual([]);
	});

	it("flags a silent run and a tool running too long", () => {
		expect(base([start, ev("message", NOW - 12 * MIN)])).toEqual(["silent 12m"]);
		const long = base([start, ev("tool_start", NOW - 6 * MIN, { name: "bash" }, "c1"), ev("message", NOW - 1 * MIN)]);
		expect(long).toEqual(["bash running 6m"]);
	});

	it("flags a run that ended on a question or an options list", () => {
		expect(endsWithQuestion("Which one should I use?")).toBe(true);
		expect(endsWithQuestion("Pick:\n- a: fast\n- b: safe\nWhich?\n- A) one\n- B) two")).toBe(true);
		expect(endsWithQuestion("All done.")).toBe(false);
		expect(base([start, ev("message", NOW - 1, { text: { text: "Shall I continue?" } })])).toEqual([
			"asked a question",
		]);
	});

	it("flags the last failing check with its count and age", () => {
		const events = [
			start,
			...bash("t1", "bun test test/budget", NOW - 3 * MIN, "failed", "2 fail\n10 pass"),
			ev("message", NOW - 1),
		];
		expect(base(events)).toEqual(["tests ✘ 2 failing (3m ago)"]);
		// A later green run clears it.
		expect(base([...events, ...bash("t2", "bun test", NOW - 2 * MIN)])).toEqual([]);
		expect(
			base([start, ...bash("c1", "bun run check:types", NOW - 2 * MIN, "failed"), ev("message", NOW - 1)]),
		).toEqual(["types ✘ (2m ago)"]);
		expect(base([start, ...bash("l1", "npx oxlint src", NOW - 2 * MIN, "failed"), ev("message", NOW - 1)])).toEqual([
			"lint ✘ (2m ago)",
		]);
	});

	it("counts this run's tool errors and retries, not an earlier run's", () => {
		const old = [
			ev("run_start", 1),
			ev("tool_end", 2, { name: "read", status: "failed" }, "o1"),
			ev("run_end", 3, { status: "completed" }),
		];
		const events = [
			...old,
			start,
			ev("tool_end", NOW - 5, { name: "edit", status: "failed" }, "e1"),
			ev("tool_end", NOW - 4, { name: "edit", status: "failed" }, "e2"),
			ev("retry", NOW - 3),
			ev("message", NOW - 1),
		];
		expect(base(events)).toEqual(["2 tool errors", "1 retry"]);
	});

	it("flags a required skill not read through skill://, and waiting states", () => {
		const read = ev(
			"tool_start",
			NOW - 9 * MIN,
			{ name: "read", args: { text: '{"path":"skill://omp-router"}' } },
			"s1",
		);
		expect(skillsRead([read])).toEqual(["omp-router"]);
		const events = [start, read, ev("tool_end", NOW - 9 * MIN + 1, { name: "read" }, "s1"), ev("message", NOW - 1)];
		expect(base(events, { requiredSkills: ["omp-router", "omp-software-builder"] })).toEqual([
			"skill omp-software-builder not loaded",
		]);
		expect(base([start, ev("message", NOW - 1)], { state: "waiting_approval" })).toEqual(["waiting: approval"]);
		expect(
			base([start, ev("message", NOW - 1)], { state: "paused", running: false, pausedReason: "budget: out" }),
		).toEqual(["waiting: budget"]);
		expect(base([start, ev("message", NOW - 1)], { endpointDown: true })).toEqual(["waiting: endpoint"]);
	});

	it("finds the open tool and the specs touched this run", () => {
		const events = [
			ev("run_start", 1),
			ev("tool_start", 2, { name: "read", args: { text: '{"path":".omp/spec/features/old.md"}' } }, "a"),
			start,
			ev(
				"tool_start",
				NOW - 50_000,
				{ name: "read", args: { text: '{"path":".omp/spec/features/cost-awareness.md"}' } },
				"b",
			),
			ev("tool_end", NOW - 49_000, { name: "read" }, "b"),
			ev("tool_start", NOW - 42_000, { name: "bash", args: { text: '{"command":"bun test"}' } }, "c"),
		];
		const s = runStartIndex(events);
		expect(openTool(events, s, NOW)).toEqual({ name: "bash", args: "bun test", elapsedMs: 42_000 });
		expect(specsTouched(events, s)).toEqual([".omp/spec/features/cost-awareness.md"]);
	});
});
