/** @jsxImportSource @oh-my-pi/pi-tui */
/** The durable bots HUD: row wording per state, the quiet fold, its look, and the feed's no-bot fast path. */
import { describe, expect, test } from "bun:test";
import { createRoot, type JSXNode, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { type Block, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { BotDetail, BotPanelRow } from "../../../src/durable/panel";
import type { SubLine } from "../../../src/durable/subtree";
import { durableBotDetailText } from "../../../src/modes/view-model/overlays/durable-bot-detail";
import {
	DURABLE_BOTS_QUIET_MS,
	DurableBotsFeed,
	DurableBotsHud,
	DurableBotsHudModel,
	durableBotRowText,
	durableBotsQuiet,
} from "../../../src/ui/dock";

const NOW = 1_700_000_000_000;
const env = staticEnvironment(loadThemeSync("dark"), { now: NOW });

function paint(factory: () => JSXNode, width = 100): { rows: string[]; block: Block } {
	return createRoot(dispose => {
		try {
			const nodes = resolveChildren(factory())();
			const root: UiNode | undefined = nodes[0];
			const block = root ? paintNode(env, root, width) : { rows: [] };
			return { rows: block.rows.map(row => stripEscapes(row).trimEnd()), block };
		} finally {
			dispose();
		}
	});
}

const ZERO = { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };

function bot(id: string, extra: Partial<BotPanelRow> = {}): BotPanelRow {
	return { id, name: id, state: "idle", totals: ZERO, pendingApprovals: 0, ...extra };
}

const running = bot("bot-a", {
	name: "Triage",
	state: "running",
	runStartedAt: NOW - 125_000,
	runUsage: { input: 9000, output: 3000, cacheRead: 0, cacheWrite: 0, total: 12_000, cost: 0.042 },
	totals: { ...ZERO, runs: 4, cost: 0.42 },
	budget: { workflowId: "wf", spent: 0.42, ceiling: 5, unit: "usd", status: "ok" },
	todos: { done: 3, total: 7 },
	subagents: 2,
	activity: "Reading\tthe inbox",
	lastActivityAt: NOW,
});

describe("durableBotRowText", () => {
	test("a running bot: elapsed, run tokens and cost, budget pair, todos, subagents, activity", () => {
		expect(durableBotRowText(running, NOW)).toEqual({
			state: "running",
			meta: ["2m5s", "$0.042 ($1.21/hr)", "$0.42 / $5.00", "budget out in 3h47m", "todos 3/7", "2 subagents"],
			activity: "Reading   the inbox",
		});
	});

	test("a frugal bot shows its spend against the cap", () => {
		const row = bot("f", {
			policy: "frugal",
			budget: { workflowId: "w", spent: 0.31, ceiling: 5, unit: "usd", status: "active" },
		});
		expect(durableBotRowText(row, NOW).meta).toEqual(["frugal · $0.31 of $5"]);
	});

	test("an idle bot without a budget shows its cumulative cost and next wake", () => {
		const row = bot("bot-b", { totals: { ...ZERO, runs: 2, cost: 1.5 }, nextWakeAt: NOW + 300_000 });
		expect(durableBotRowText(row, NOW)).toEqual({ state: "idle", meta: ["$1.50 total", "wakes in 5m"] });
	});

	test("an idle bot never run shows no cost; an overdue wake reads due", () => {
		expect(durableBotRowText(bot("bot-c", { nextWakeAt: NOW - 1 }), NOW).meta).toEqual(["wake due"]);
	});

	test("task progress beside the todos, with a lag marker when the todos trail the cards", () => {
		const progress = { state: "running" as const, cards: { done: 4, total: 6, file: ".omp/tasks/c.md" }, commits: 8 };
		expect(durableBotRowText(bot("lag", { ...progress, todos: { done: 0, total: 6 } }), NOW).meta).toEqual([
			"cards 4/6",
			"8 commits",
			"⚠ todos 0/6",
		]);
		expect(durableBotRowText(bot("ok", { ...progress, todos: { done: 4, total: 6 } }), NOW).meta).toEqual([
			"cards 4/6",
			"8 commits",
			"todos 4/6",
		]);
	});

	test("a session total without a run-start total is labelled session, never the run's", () => {
		const usage = { input: 21_000_000, output: 0, cacheRead: 0, cacheWrite: 0, total: 21_000_000, cost: 7.58 };
		expect(durableBotRowText(bot("auto", { state: "running", sessionUsage: usage }), NOW).meta).toEqual([
			"21M tok $7.58 session",
		]);
	});

	test("waiting, paused and failed states", () => {
		expect(durableBotRowText(bot("w", { state: "waiting_approval", pendingApprovals: 2 }), NOW)).toEqual({
			state: "waiting approval",
			meta: ["2 pending approvals"],
		});
		expect(durableBotRowText(bot("p", { state: "paused", pausedReason: "budget" }), NOW).state).toBe(
			"paused: budget",
		);
		expect(durableBotRowText(bot("f", { state: "failed", subagents: 1 }), NOW)).toEqual({
			state: "failed",
			meta: ["1 subagent"],
		});
	});
});

describe("durableBotsQuiet", () => {
	test("quiet only when every bot is idle and inactive past the threshold", () => {
		const old = NOW - DURABLE_BOTS_QUIET_MS - 1;
		expect(durableBotsQuiet([bot("a", { lastActivityAt: old }), bot("b")], NOW)).toBe(true);
		expect(durableBotsQuiet([bot("a", { lastActivityAt: NOW - 1000 })], NOW)).toBe(false);
		expect(durableBotsQuiet([running], NOW)).toBe(false);
	});
});

describe("DurableBotsHud", () => {
	test("renders nothing without bots", () => {
		expect(paint(() => <DurableBotsHud model={new DurableBotsHudModel()} />).rows).toEqual([]);
	});

	test("header, one row per bot with its activity, click targets", () => {
		const model = new DurableBotsHudModel();
		model.rows.set([
			running,
			bot("bot-b", { name: "Digest", totals: { ...ZERO, runs: 2, cost: 1.5 }, nextWakeAt: NOW + 300_000 }),
		]);
		const { rows, block } = paint(() => <DurableBotsHud model={model} />, 130);
		expect(rows).toEqual([
			"",
			" Durable bots · 1 running",
			"  ├─ ⟳ Triage running · 2m5s · $0.042 ($1.21/hr) · $0.42 / $5.00 · budget out in 3h47m · todos 3/7 · 2 subagents",
			"  │  └ Reading   the inbox",
			"  └─ ○ Digest idle · $1.50 total · wakes in 5m",
		]);
		expect(block.hits?.map(hit => [hit.row, hit.height, hit.act])).toEqual([
			[2, 2, "durableBots.focus=bot-a"],
			[4, 1, "durableBots.focus=bot-b"],
		]);
	});

	test("folds to its header while every bot is idle and quiet; the header expands", () => {
		const model = new DurableBotsHudModel();
		model.rows.set([bot("bot-b", { name: "Digest", lastActivityAt: NOW - DURABLE_BOTS_QUIET_MS - 1 })]);
		const { rows, block } = paint(() => <DurableBotsHud model={model} />);
		expect(rows).toEqual(["", " Durable bots · 1 idle"]);
		expect(block.hits?.map(hit => hit.act)).toEqual(["durableBots.toggle"]);
	});
});

describe("DurableBotsHud sub-line tree", () => {
	const MIN = 60_000;
	const line = (kind: SubLine["kind"], text: string, extra: Partial<SubLine> = {}): SubLine => ({
		kind,
		icon: text[0] ?? "",
		text,
		depth: 0,
		...extra,
	});

	test("renders the costbot / autonomybot tree with connectors, nesting and the warning line", () => {
		const costbot = bot("bot-c", {
			name: "costbot",
			state: "running",
			runStartedAt: NOW - 36 * MIN,
			runUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1, cost: 15.38 },
			cards: { done: 5, total: 6, file: ".omp/tasks/c.md" },
			commits: 8,
			todos: { done: 0, total: 6 },
			lines: [
				line("activity", "▸ bash  bun test test/budget  · 42s"),
				line("warning", "⚠ old build · silent 12m", { warn: true }),
				line("subagent", "⟳ Card06Acceptance  task · writing docs/budgets.md · $1.20"),
				line("subagent", "○ Card06.Helper  explore · done", { depth: 1 }),
				line("job", "◷ job  bun test  running · 1m10s"),
				line("workspace", "⌂ feature/cost-awareness · 3 dirty · ↑9 · last commit 6m ago"),
			],
		});
		const idle = bot("bot-a", {
			name: "autonomybot",
			totals: { ...ZERO, runs: 1, cost: 7.58 },
			activity: "last run: completed 3m ago · $7.58",
			lines: [line("wake", '⧗ next wake in 5m: "Built-in notifications"')],
		});
		const model = new DurableBotsHudModel();
		model.rows.set([costbot, idle]);
		const { rows } = paint(() => <DurableBotsHud model={model} />, 140);
		expect(rows).toEqual([
			"",
			" Durable bots · 1 running",
			"  ├─ ⟳ costbot running · 36m · $15.38 ($26/hr) · cards 5/6 · 8 commits · ⚠ todos 0/6",
			"  │  ├─ ▸ bash  bun test test/budget  · 42s",
			"  │  ├─ ⚠ old build · silent 12m",
			"  │  ├─ ⟳ Card06Acceptance  task · writing docs/budgets.md · $1.20",
			"  │  │  ├─ ○ Card06.Helper  explore · done",
			"  │  ├─ ◷ job  bun test  running · 1m10s",
			"  │  └─ ⌂ feature/cost-awareness · 3 dirty · ↑9 · last commit 6m ago",
			"  └─ ○ autonomybot idle · $7.58 total · last run: completed 3m ago · $7.58",
			'     └─ ⧗ next wake in 5m: "Built-in notifications"',
		]);
	});

	test("folds past six sub-lines into a count; the expanded dock shows them all", () => {
		const many = bot("bot-m", {
			name: "busy",
			state: "running",
			lines: Array.from({ length: 8 }, (_, i) => line("spec", `§ spec${i}`)),
		});
		const model = new DurableBotsHudModel();
		model.rows.set([many]);
		const folded = paint(() => <DurableBotsHud model={model} />, 100).rows;
		expect(folded.filter(r => r.includes("§ spec"))).toHaveLength(6);
		expect(folded.at(-1)).toBe("     └─ … 2 more (/bots busy)");
		model.expanded.set(true);
		const full = paint(() => <DurableBotsHud model={model} />, 100).rows;
		expect(full.filter(r => r.includes("§ spec"))).toHaveLength(8);
		expect(full.some(r => r.includes("more (/bots"))).toBe(false);
	});
});

describe("DurableBotsHud notification badge", () => {
	test("highlights the bot's row for a minute after a notification", () => {
		const model = new DurableBotsHudModel();
		model.rows.set([bot("bot-a", { name: "costbot", state: "running" })]);
		model.badges.set({ "bot-a": { text: "finished", at: NOW - 30_000 } });
		expect(paint(() => <DurableBotsHud model={model} />, 100).rows.join("\n")).toContain(
			"costbot running ● finished",
		);
		model.badges.set({ "bot-a": { text: "finished", at: NOW - 61_000 } });
		expect(paint(() => <DurableBotsHud model={model} />, 100).rows.join("\n")).not.toContain("finished");
	});
});

describe("DurableBotsFeed", () => {
	test("skips loading while no bot exists and clears rows once they are gone", async () => {
		const model = new DurableBotsHudModel();
		let exists = false;
		let loads = 0;
		const feed = new DurableBotsFeed(model, {
			root: "/nowhere",
			anyBots: async () => exists,
			load: async () => {
				loads++;
				return [running];
			},
		});
		await feed.refresh();
		expect(loads).toBe(0);
		exists = true;
		await feed.refresh();
		expect(model.rows()).toEqual([running]);
		exists = false;
		await feed.refresh();
		expect(model.rows()).toEqual([]);
		expect(loads).toBe(1);
	});
});

describe("durableBotDetailText runs and events", () => {
	const detail = (patch: Partial<BotDetail>): BotDetail => ({
		row: running,
		events: [],
		todos: [],
		subagents: [],
		runs: [],
		approvals: [],
		...patch,
	});

	test("lists the run in flight first with its live usage, and folded retries with their count", () => {
		const text = stripEscapes(
			durableBotDetailText(
				loadThemeSync("dark"),
				detail({
					runs: [
						{ startedAt: NOW - 125_000, endedAt: NOW, status: "running", live: true, usage: running.runUsage },
						{ endedAt: NOW - 3_600_000, status: "retry", count: 3, error: "busy: host busy" },
					],
				}),
				NOW,
			),
		);
		const runs = text.slice(text.indexOf("Runs"));
		expect(runs.split("\n").slice(1, 3)).toEqual([
			"running · 2m5s · 12K tok $0.042",
			"retry ×3 1h ago busy: host busy",
		]);
	});

	test("gives each recent event one line of detail", () => {
		const ev = (type: string, ts: number, data: Record<string, unknown>, ids?: Record<string, unknown>) =>
			({ ts: NOW - ts, botId: "bot-a", type, data, ...(ids ? { ids } : {}) }) as never;
		const text = stripEscapes(
			durableBotDetailText(
				loadThemeSync("dark"),
				detail({
					events: [
						ev(
							"tool_start",
							5000,
							{ name: "bash", args: { text: '{"command":"git status"}' } },
							{ toolCallId: "c1" },
						),
						ev("tool_end", 4000, { name: "bash", status: "failed" }, { toolCallId: "c1" }),
						ev("message", 3000, { role: "assistant", text: { text: "All tests pass now" } }),
						ev("subagent_start", 2000, { id: "Scan", status: "running" }, { subagentId: "Scan" }),
						ev("run_end", 1000, { status: "completed" }),
					],
				}),
				NOW,
			),
		);
		const events = text.slice(text.indexOf("Recent events")).split("\n").slice(1);
		expect(events.map(line => line.slice(13))).toEqual([
			"run_end completed",
			"subagent_start Scan",
			"message All tests pass now",
			'tool_end ✘ bash {"command":"git status"}',
			'tool_start bash {"command":"git status"}',
		]);
	});
});

describe("durableBotDetailText", () => {
	test("lists todos, subagents, runs with cost, last result, approvals and events", () => {
		const text = stripEscapes(
			durableBotDetailText(
				loadThemeSync("dark"),
				{
					row: running,
					events: [{ ts: NOW - 60_000, botId: "bot-a", type: "wake", data: {} } as never],
					todos: [{ content: "Sort mail", status: "completed" }],
					subagents: [{ id: "Scan", status: "running", tokens: 2000, cost: 0.01 }],
					runs: [
						{
							endedAt: NOW - 3_600_000,
							startedAt: NOW - 3_660_000,
							status: "completed",
							usage: running.runUsage,
						},
					],
					lastResult: "Done:\nall clear",
					approvals: [],
				},
				NOW,
			),
		);
		expect(text).toContain("Sort mail");
		expect(text).toContain("Scan running · 2K tok · $0.010");
		expect(text).toContain("completed 1h ago · 1m · 12K tok $0.042");
		expect(text).toContain("Done:\nall clear");
		expect(text).toContain("wake");
		expect(text).not.toContain("Pending approvals");
		expect(text).not.toContain("incl. subagents");
		const withTree = stripEscapes(
			durableBotDetailText(
				loadThemeSync("dark"),
				{ row: { ...running, inclSubagents: true }, events: [], todos: [], subagents: [], runs: [], approvals: [] },
				NOW,
			),
		);
		expect(withTree.split("\n")[1]).toContain("incl. subagents");
	});
});
