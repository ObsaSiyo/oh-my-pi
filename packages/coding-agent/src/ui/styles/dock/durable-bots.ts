/**
 * Terminal look of the durable bots HUD (`col` `omp.hud.durableBots`), the
 * subagents HUD's twin: a blank row; inset `Durable bots` (bold accent) and a
 * dim ` · 1 running` count; then the bots as a dim tree: the state icon
 * (running accent, waiting warning, failed error, paused muted, idle dim),
 * the name bold, the state colored like its icon and the dim ` · ` trail;
 * a dim `└ activity` row under a bot that has one; then the dim expander.
 * Folded (the shared dock state, or every bot idle and quiet) only the header
 * shows, the quiet one with an idle count.
 * Every row is cut to the width. Clicks on a bot's rows send
 * `durableBots.focus=<id>`, on the expander or folded header `durableBots.toggle`.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { BotPanelRow } from "../../../durable/panel";
import { foldSubLines } from "../../../durable/subtree";
import type { BotState } from "../../../durable/types";
import { type DurableBotsHudModel, durableBotLine, durableBotRowText, durableBotsQuiet } from "../../dock/durable-bots";
import { subagentLayout } from "../../dock/subagents";
import { termOf } from "../messages/fill";

/** Each state's icon and color. */
const STATE_LOOK: Readonly<Record<BotState, readonly [string, string]>> = {
	running: ["status.running", "accent"],
	waiting_approval: ["status.warning", "warning"],
	failed: ["status.error", "error"],
	paused: ["status.disabled", "muted"],
	idle: ["status.shadowed", "dim"],
};

/** A bot's state icon and colored state word, for the HUD and its drill-down. */
export function durableBotStateLook(theme: Theme, state: BotState, label: string): { icon: string; state: string } {
	const [symbol, color] = STATE_LOOK[state];
	return { icon: theme.fg(color, theme.symbols.symbol(symbol)), state: theme.fg(color, label) };
}

/** How long a notification badge stays on its row. */
const BADGE_MS = 60_000;

function botLine(
	theme: Theme,
	row: BotPanelRow,
	now: number,
	width: number,
	badge?: { text: string; at: number },
): { head: string; activity?: string } {
	const text = durableBotRowText(row, now);
	const look = durableBotStateLook(theme, row.state, text.state);
	const sep = theme.symbols.symbol("sep.dot");
	const trail = text.meta.map(part => `${sep}${part}`).join("");
	const head = truncate(
		`${look.icon} ${theme.style("strong", durableBotLine(row.name))} ${look.state}${theme.fg("dim", trail)}${
			badge && now - badge.at < BADGE_MS ? theme.fg("accent", ` ● ${durableBotLine(badge.text)}`) : ""
		}`,
		width,
		"",
	);
	return { head, ...(text.activity ? { activity: text.activity } : {}) };
}

function header(theme: Theme, rows: readonly BotPanelRow[], quiet: boolean): string {
	const counts = new Map<BotState, number>();
	for (const row of rows) counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
	const parts: string[] = [];
	if (quiet) parts.push(`${rows.length} idle`);
	else {
		parts.push(`${counts.get("running") ?? 0} running`);
		if (counts.get("waiting_approval")) parts.push(`${counts.get("waiting_approval")} waiting`);
		if (counts.get("failed")) parts.push(`${counts.get("failed")} failed`);
	}
	const sep = theme.symbols.symbol("sep.dot");
	return `${theme.style("strong", theme.fg("accent", "Durable bots"))}${theme.fg("dim", parts.map(p => `${sep}${p}`).join(""))}`;
}

function paintDurableBots(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ durableBots: DurableBotsHudModel }>(node).durableBots;
	const bots = model?.rows() ?? [];
	if (!model || bots.length === 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const dim = (text: string): string => theme.fg("dim", text);
	const symbols = theme.symbols;
	const content = Math.max(0, cx.width - 2);
	const pad = " ";
	const now = cx.now();
	const expanded = model.expanded();
	const folded = model.folded();
	const quiet = !expanded && !folded && durableBotsQuiet(bots, now);
	const rows = ["", `${pad}${truncate(header(theme, bots, quiet), content)}`];
	const hits: Hit[] = [];
	if (quiet || folded) {
		hits.push({ row: 1, col: 0, width: cx.width, height: 1, node, act: "durableBots.toggle" });
		return { rows, hits };
	}
	const layout = subagentLayout(bots.length, expanded);
	for (let index = 0; index < layout.items; index++) {
		const bot = bots[index]!;
		const last = index === layout.items - 1 && !layout.toggle;
		const lead = ` ${dim(symbols.symbol(last ? "tree.last" : "tree.branch"))} `;
		const top = rows.length;
		const line = botLine(theme, bot, now, Math.max(0, content - visibleWidth(lead)), model.badges()[bot.id]);
		rows.push(`${pad}${truncate(`${lead}${line.head}`, content, "")}`);
		const guide = last ? "    " : ` ${dim(symbols.symbol("tree.vertical"))}  `;
		if (bot.lines && bot.lines.length > 0) {
			// Every line when the dock is expanded; otherwise the first few and a `… n more` row.
			const { shown, more } = expanded ? { shown: bot.lines, more: 0 } : foldSubLines(bot.lines);
			const total = shown.length + (more > 0 ? 1 : 0);
			const stem = dim(symbols.symbol("tree.vertical"));
			shown.forEach((sub, i) => {
				const end = i === total - 1;
				const nest = sub.depth === 1 ? `${stem}  ` : "";
				const hook = `${dim(symbols.symbol(end ? "tree.last" : "tree.branch"))} `;
				const room = Math.max(0, content - visibleWidth(guide) - visibleWidth(nest) - visibleWidth(hook));
				const text = truncate(durableBotLine(sub.text), room);
				rows.push(
					`${pad}${truncate(`${guide}${nest}${hook}${sub.warn ? theme.fg("warning", text) : dim(text)}`, content, "")}`,
				);
			});
			if (more > 0) {
				const hook = `${dim(symbols.symbol("tree.last"))} `;
				rows.push(
					`${pad}${truncate(`${guide}${hook}${dim(`… ${more} more (/bots ${durableBotLine(bot.name)})`)}`, content, "")}`,
				);
			}
		} else if (line.activity) {
			const hook = `${dim(symbols.symbol("tree.hook"))} `;
			const room = Math.max(0, content - visibleWidth(guide) - visibleWidth(hook));
			rows.push(`${pad}${truncate(`${guide}${hook}${dim(truncate(line.activity, room))}`, content, "")}`);
		}
		hits.push({
			row: top,
			col: 0,
			width: cx.width,
			height: rows.length - top,
			node,
			act: `durableBots.focus=${bot.id}`,
		});
	}
	if (layout.toggle) {
		const label = layout.toggle === "expand" ? `… ${bots.length - layout.items} more — expand` : "… show less";
		hits.push({ row: rows.length, col: 0, width: cx.width, height: 1, node, act: "durableBots.toggle" });
		rows.push(`${pad}${truncate(` ${dim(label)}`, content, "")}`);
	}
	return { rows, hits };
}

defineRolePainter("col", "omp.hud.durableBots", paintDurableBots);
