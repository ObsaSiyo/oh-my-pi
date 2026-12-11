/**
 * The durable bot drill-down report: the HUD row, then Activity, Todos,
 * Subagents, Runs (newest first, with tokens and cost), Last result, Pending
 * approvals and Recent events. Styled SGR text for `showCommandReport`; every
 * untrusted string is sanitized to one line.
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import type { BotDetail, BotPanelRow } from "../../../durable/panel";
import { durableBotLine, durableBotRowText } from "../../../ui/dock/durable-bots";
import { durableBotStateLook } from "../../../ui/styles/dock/durable-bots";
import { formatCost } from "./agent-hub-renderer";

/** Runs and events the report lists. */
const DETAIL_RUNS = 10;
const DETAIL_EVENTS = 15;

/** `5m ago` at `now`. */
function ago(ts: number, now: number): string {
	return now - ts < 1000 ? "just now" : `${formatDuration(now - ts)} ago`;
}

/** The bot list `/bots` shows without an argument: one HUD row per bot. */
export function durableBotsListText(theme: Theme, rows: readonly BotPanelRow[], now: number): string {
	if (rows.length === 0) return theme.fg("dim", "No durable bots.");
	const sep = theme.symbols.symbol("sep.dot");
	const lines = rows.map(row => {
		const text = durableBotRowText(row, now);
		const look = durableBotStateLook(theme, row.state, text.state);
		const id = theme.fg("dim", ` (${durableBotLine(row.id)})`);
		return `${look.icon} ${theme.style("strong", durableBotLine(row.name))}${id} ${look.state}${theme.fg("dim", text.meta.map(m => `${sep}${m}`).join(""))}`;
	});
	return [...lines, "", theme.fg("dim", "/bots <name> opens a bot's details.")].join("\n");
}

/** See the module docs. */
export function durableBotDetailText(theme: Theme, detail: BotDetail, now: number): string {
	const sep = theme.symbols.symbol("sep.dot");
	const dim = (text: string): string => theme.fg("dim", text);
	const heading = (text: string): string => `\n${theme.style("strong", theme.fg("accent", text))}`;
	const row = detail.row;
	const text = durableBotRowText(row, now);
	const look = durableBotStateLook(theme, row.state, text.state);
	const lines = [
		`${look.icon} ${theme.style("strong", durableBotLine(row.name))} ${look.state}${dim(text.meta.map(m => `${sep}${m}`).join(""))}`,
		dim(
			`${durableBotLine(row.id)}${sep}${row.totals.runs} runs${sep}${formatNumber(row.totals.total)} tok${sep}${formatCost(row.totals.cost)} total`,
		),
	];
	if (text.activity) lines.push(heading("Activity"), text.activity);
	if (detail.todos.length > 0) {
		lines.push(heading("Todos"));
		for (const todo of detail.todos) {
			const mark =
				todo.status === "completed"
					? theme.fg("success", theme.symbols.symbol("status.success"))
					: todo.status === "in_progress"
						? theme.fg("accent", theme.symbols.symbol("status.running"))
						: dim(theme.symbols.symbol("status.shadowed"));
			lines.push(`${mark} ${durableBotLine(todo.content)}`);
		}
	}
	if (detail.subagents.length > 0) {
		lines.push(heading("Subagents"));
		for (const agent of detail.subagents) {
			const usage = [
				...(agent.tokens !== undefined ? [`${formatNumber(agent.tokens)} tok`] : []),
				...(agent.cost !== undefined ? [formatCost(agent.cost)] : []),
			];
			const type = agent.agent ? dim(` ⟨${durableBotLine(agent.agent)}⟩`) : "";
			const description = agent.description ? `: ${durableBotLine(agent.description)}` : "";
			lines.push(
				`${theme.style("strong", durableBotLine(agent.id))}${type}${description} ${dim(`${durableBotLine(agent.status)}${usage.map(u => `${sep}${u}`).join("")}`)}`,
			);
		}
	}
	if (detail.runs.length > 0) {
		lines.push(heading("Runs"));
		for (const run of detail.runs.slice(-DETAIL_RUNS).reverse()) {
			const color = run.status === "ok" || run.status === "completed" ? "success" : run.error ? "error" : "muted";
			const parts = [
				ago(run.endedAt, now),
				...(run.startedAt !== undefined ? [formatDuration(Math.max(0, run.endedAt - run.startedAt))] : []),
				...(run.usage ? [`${formatNumber(run.usage.total)} tok`, formatCost(run.usage.cost)] : []),
			];
			const error = run.error ? ` ${theme.fg("error", durableBotLine(run.error))}` : "";
			lines.push(`${theme.fg(color, durableBotLine(run.status))} ${dim(parts.join(sep))}${error}`);
		}
	}
	if (detail.lastResult?.trim())
		lines.push(heading("Last result"), ...detail.lastResult.trim().split(/\r?\n/).map(durableBotLine));
	if (detail.approvals.length > 0) {
		lines.push(heading("Pending approvals"));
		for (const item of detail.approvals)
			lines.push(
				`${theme.fg("warning", theme.symbols.symbol("status.warning"))} ${durableBotLine(item.title)} ${dim(`${durableBotLine(item.kind)}${sep}${durableBotLine(item.id)}${sep}expires in ${formatDuration(Math.max(0, item.expiresAt - now))}`)}`,
			);
	}
	if (detail.events.length > 0) {
		lines.push(heading("Recent events"));
		for (const event of detail.events.slice(-DETAIL_EVENTS).reverse())
			lines.push(`${dim(ago(event.ts, now).padEnd(12))} ${durableBotLine(event.type)}`);
	}
	return lines.join("\n");
}
