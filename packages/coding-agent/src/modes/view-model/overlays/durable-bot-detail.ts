/**
 * The durable bot drill-down report: the HUD row, then Activity, Todos,
 * Subagents, Runs (newest first, with tokens and cost), Last result, Pending
 * approvals and Recent events. Styled SGR text for `showCommandReport`; every
 * untrusted string is sanitized to one line.
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { BotDetail, BotPanelRow } from "../../../durable/panel";
import type { BotEvent } from "../../../durable/types";
import { durableBotLine, durableBotRowText } from "../../../ui/dock/durable-bots";
import { durableBotStateLook } from "../../../ui/styles/dock/durable-bots";
import { formatCost } from "./agent-hub-renderer";

/** Runs and events the report lists. */
const DETAIL_RUNS = 10;
const DETAIL_EVENTS = 15;

/** Characters of a tool's args, or of a message, an event line shows. */
const EVENT_DETAIL_CHARS = 60;

/** A journal text field: a bounded `{ text }` or a plain string. */
function fieldText(value: unknown): string | undefined {
	const text = isRecord(value) ? value.text : value;
	return typeof text === "string" && text.trim() ? text : undefined;
}

function clip(text: string): string {
	const line = durableBotLine(text);
	return line.length > EVENT_DETAIL_CHARS ? `${line.slice(0, EVENT_DETAIL_CHARS - 1)}…` : line;
}

/**
 * One line of detail for a journal event: a tool's name and the start of its args (`tool_end` takes the
 * args of its `tool_start`, by tool call id; ✘ when it failed), a message's first words, a subagent
 * event's id, a run end's status. `toolArgs` maps tool call ids to their args.
 */
export function durableBotEventDetail(event: BotEvent, toolArgs: ReadonlyMap<string, string>): string {
	const data = event.data;
	const callId = typeof event.ids?.toolCallId === "string" ? event.ids.toolCallId : undefined;
	switch (event.type as string) {
		case "tool_start":
		case "tool_end": {
			const name = typeof data.name === "string" ? durableBotLine(data.name) : "tool";
			const args = fieldText(data.args) ?? (callId ? toolArgs.get(callId) : undefined);
			const failed = event.type === ("tool_end" as string) && data.status === "failed" ? "✘ " : "";
			return `${failed}${name}${args ? ` ${clip(args)}` : ""}`;
		}
		case "message": {
			const text = fieldText(data.text);
			return text ? clip(text) : "";
		}
		case "run_end":
			return `${String(data.status ?? "completed")}${typeof data.error === "string" ? `: ${clip(data.error)}` : ""}`;
		default: {
			const subagent =
				event.ids?.subagentId ?? data.subagentId ?? (event.type.startsWith("subagent") ? data.id : undefined);
			return typeof subagent === "string" ? durableBotLine(subagent) : "";
		}
	}
}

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
			`${durableBotLine(row.id)}${sep}${row.totals.runs} runs${sep}${formatNumber(row.totals.total)} tok${sep}${formatCost(row.totals.cost)} total${row.inclSubagents ? `${sep}incl. subagents` : ""}`,
		),
	];
	if (row.lines && row.lines.length > 0) {
		// Every sub-line, unfolded, in the row's section order.
		lines.push(heading("Overview"));
		for (const sub of row.lines) {
			const body = durableBotLine(sub.text);
			lines.push(`${sub.depth === 1 ? "  " : ""}${sub.warn ? theme.fg("warning", body) : body}`);
		}
	} else if (text.activity) lines.push(heading("Activity"), text.activity);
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
		for (const run of detail.runs.slice(0, DETAIL_RUNS)) {
			const usage = run.usage ? [`${formatNumber(run.usage.total)} tok ${formatCost(run.usage.cost)}`] : [];
			if (run.live) {
				const elapsed = run.startedAt !== undefined ? [formatDuration(Math.max(0, now - run.startedAt))] : [];
				lines.push(
					`${theme.fg("accent", "running")}${dim([...elapsed, ...usage].map(p => `${sep}${p}`).join(""))}`,
				);
				continue;
			}
			const color = run.status === "ok" || run.status === "completed" ? "success" : run.error ? "error" : "muted";
			const parts = [
				ago(run.endedAt, now),
				...(run.startedAt !== undefined ? [formatDuration(Math.max(0, run.endedAt - run.startedAt))] : []),
				...usage,
			];
			const count = run.count && run.count > 1 ? ` ×${run.count}` : "";
			const error = run.error ? ` ${theme.fg("error", durableBotLine(run.error))}` : "";
			lines.push(`${theme.fg(color, durableBotLine(run.status))}${count} ${dim(parts.join(sep))}${error}`);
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
		const toolArgs = new Map<string, string>();
		for (const event of detail.events) {
			const callId = event.ids?.toolCallId;
			const args = fieldText(event.data.args);
			if ((event.type as string) === "tool_start" && typeof callId === "string" && args) toolArgs.set(callId, args);
		}
		for (const event of detail.events.slice(-DETAIL_EVENTS).reverse()) {
			const more = durableBotEventDetail(event, toolArgs);
			lines.push(
				`${dim(ago(event.ts, now).padEnd(12))} ${durableBotLine(event.type)}${more ? ` ${dim(more)}` : ""}`,
			);
		}
	}
	return lines.join("\n");
}
