/** @jsxImportSource @oh-my-pi/pi-tui */
import "../../../src/ui/styles/dock";
import { describe, expect, test, vi } from "bun:test";
import { createRoot, type JSXNode, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { KeybindingsManager } from "../../../src/config/keybindings/keybindings";
import type { BotPanelRow } from "../../../src/durable/panel";
import { InputController } from "../../../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../../../src/modes/types";
import {
	DockExpansion,
	DurableBotsHud,
	DurableBotsHudModel,
	type SubagentEntry,
	SubagentHud,
	SubagentHudModel,
} from "../../../src/ui/dock";

const NOW = 1_700_000_000_000;
const env = staticEnvironment(loadThemeSync("dark"), { now: NOW });

function paint(factory: () => JSXNode): string[] {
	return createRoot(dispose => {
		try {
			const root: UiNode | undefined = resolveChildren(factory())()[0];
			return root ? paintNode(env, root, 100).rows.map(row => stripEscapes(row).trimEnd()) : [];
		} finally {
			dispose();
		}
	});
}

const ZERO = { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
const bot = (id: string): BotPanelRow => ({
	id,
	name: id,
	state: "running",
	totals: ZERO,
	pendingApprovals: 0,
	runStartedAt: NOW - 5_000,
	activity: "▸ bash ls",
});
const agent = (id: string): SubagentEntry => ({ id, description: `work ${id}` });

function models(defaultFull = false) {
	const subagents = new SubagentHudModel();
	const bots = new DurableBotsHudModel();
	subagents.entries.set(["A", "B", "C", "D"].map(agent));
	bots.rows.set(["b1", "b2", "b3", "b4"].map(bot));
	const dock = new DockExpansion(subagents, bots, () => defaultFull);
	return { subagents, bots, dock };
}

describe("dock expansion", () => {
	test("folded, both panels render only their header line; expanded, every row and sub-line", () => {
		const { subagents, bots, dock } = models();
		dock.set(false);
		expect(paint(() => <DurableBotsHud model={bots} />)).toEqual(["", " Durable bots · 4 running"]);
		expect(paint(() => <SubagentHud model={subagents} />).filter(Boolean)).toHaveLength(1);
		dock.set(true);
		const expanded = paint(() => <DurableBotsHud model={bots} />);
		expect(expanded).toHaveLength(2 + 4 * 2 + 1);
		expect(expanded.filter(row => row.includes("▸ bash ls"))).toHaveLength(4);
		expect(paint(() => <SubagentHud model={subagents} />).join("\n")).toContain("work D");
	});

	test("the click expanders of both panels and the key flip one shared state", () => {
		const { subagents, bots, dock } = models();
		// Default (collapsed setting): a few rows with an expander; its click expands both.
		expect(dock.expanded).toBe(false);
		subagents.onToggle?.();
		expect([dock.expanded, bots.expanded.peek(), bots.folded.peek(), subagents.folded.peek()]).toEqual([
			true,
			true,
			false,
			false,
		]);
		// The bots expander folds both; the bots' folded header expands both again.
		bots.onToggle?.();
		expect([subagents.folded.peek(), bots.folded.peek()]).toEqual([true, true]);
		expect(dock.toggle()).toBe(true);
		expect([subagents.folded.peek(), bots.folded.peek(), subagents.expanded.peek()]).toEqual([false, false, true]);
	});

	test("Ctrl+O toggles both panels and the tool output, and says so", () => {
		const { subagents, bots, dock } = models();
		const showStatus = vi.fn();
		const ctx = {
			toolActivity: "detailed",
			toolOutputExpanded: false,
			keybindings: KeybindingsManager.inMemory(),
			showStatus,
			toggleDockExpanded: () => dock.toggle(),
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);
		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(true);
		expect([bots.expanded.peek(), subagents.expanded.peek(), bots.folded.peek()]).toEqual([true, true, false]);
		expect(showStatus).toHaveBeenLastCalledWith(
			"Tool output expansion: enabled · Durable bots and subagents: expanded",
		);
		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(false);
		expect([bots.folded.peek(), subagents.folded.peek()]).toEqual([true, true]);
		expect(showStatus).toHaveBeenLastCalledWith(
			"Tool output expansion: disabled · Durable bots and subagents: folded",
		);
	});
});
