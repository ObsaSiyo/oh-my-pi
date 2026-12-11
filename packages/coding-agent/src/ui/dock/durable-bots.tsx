/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The pinned durable bots HUD (`durableBots` slot, text terminals), styled
 * like the subagents HUD: a blank row, a bold accent `Durable bots · 1 running`
 * header, then one tree row per bot — state icon, name, state, and a dim
 * ` · `-joined trail (current run elapsed, run tokens and cost, budget or
 * cumulative cost, todos, subagents, next wake) — with a `└ activity` row
 * under it. Collapsed to three bots with a `… n more — expand` row; folded to
 * the header alone while every bot is idle and has been quiet for
 * {@link DURABLE_BOTS_QUIET_MS}. Hidden while no bot exists.
 *
 * A click on a bot's rows opens its drill-down (`onFocus`); one on the
 * expander or the folded header toggles the list (`onToggle`). The
 * {@link DurableBotsFeed} refreshes the rows. Terminal look:
 * `src/ui/styles/dock/durable-bots.ts`.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, formatNumber, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { BotPanelRow } from "../../durable/panel";
import { formatBudgetPair } from "../../durable/usage";
import { formatCost } from "../../modes/view-model/overlays/agent-hub-renderer";
import "../styles/dock";

/** Idle bots fold to the header once their last activity is older than this, ms. */
export const DURABLE_BOTS_QUIET_MS = 10 * 60_000;
/** How often the feed looks for bots, ms. */
export const DURABLE_BOTS_REFRESH_MS = 5000;

/** What the HUD shows; {@link DurableBotsFeed} fills `rows`. */
export class DurableBotsHudModel {
	readonly rows = signal<readonly BotPanelRow[]>([]);
	/** Every bot listed (and a quiet list unfolded), with a `… show less` row. */
	/** Short highlight on a bot's row after a notification: its text and when it arrived (ms). */
	readonly badges = signal<Readonly<Record<string, { text: string; at: number }>>>({});
	readonly expanded = signal(false);
	/** Only the header line (the shared dock state is folded, see `DockExpansion`). */
	readonly folded = signal(false);
	/** A click on a bot's rows. */
	onFocus: ((id: string) => void) | undefined;
	/** A click on the expander or the folded header. */
	onToggle: (() => void) | undefined;
}

/** A bot row's words: the state, the dim trail and the activity line. */
export interface DurableBotRowText {
	readonly state: string;
	readonly meta: readonly string[];
	readonly activity?: string;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** One line of untrusted text, safe for a terminal row. */
export function durableBotLine(text: string): string {
	return replaceTabs(sanitizeText(text)).replace(/\s*[\r\n]+\s*/g, " ↵ ");
}

/** A bot row's wording at `now` (see the module docs). */
export function durableBotRowText(row: BotPanelRow, now: number): DurableBotRowText {
	const state =
		row.state === "waiting_approval"
			? "waiting approval"
			: row.state === "paused" && row.pausedReason
				? `paused: ${durableBotLine(row.pausedReason)}`
				: row.state;
	const meta: string[] = [];
	if (row.state === "running" && row.runStartedAt !== undefined)
		meta.push(formatDuration(Math.max(0, now - row.runStartedAt)));
	// Dollars per hour of the run so far, once it has run a minute.
	const elapsed = row.state === "running" && row.runStartedAt !== undefined ? now - row.runStartedAt : 0;
	const perHour = row.runUsage && elapsed >= 60_000 ? (row.runUsage.cost * 3_600_000) / elapsed : undefined;
	if (row.runUsage)
		meta.push(
			`${formatCost(row.runUsage.cost)}${perHour !== undefined ? ` ($${perHour.toFixed(perHour < 10 ? 2 : 0)}/hr)` : ""}`,
		);
	// No run-start total: the live session total, labelled so it never reads as the run's.
	else if (row.sessionUsage)
		meta.push(`${formatNumber(row.sessionUsage.total)} tok ${formatCost(row.sessionUsage.cost)} session`);
	if (row.budget) {
		meta.push(
			row.policy === "frugal"
				? `frugal · $${row.budget.spent.toFixed(2)} of $${Number(row.budget.ceiling.toFixed(2))}`
				: formatBudgetPair(row.budget.spent, row.budget.ceiling),
		);
		const left = row.budget.ceiling - row.budget.spent;
		if (perHour && perHour > 0 && left > 0)
			meta.push(`budget out in ${formatDuration((left / perHour) * 3_600_000)}`);
	} else if (row.totals.runs > 0 || row.totals.cost > 0) meta.push(`${formatCost(row.totals.cost)} total`);
	if (row.cards) meta.push(`cards ${row.cards.done}/${row.cards.total}`);
	if (row.commits !== undefined && (row.cards || row.commits > 0)) meta.push(plural(row.commits, "commit"));
	if (row.todos && row.todos.total > 0) {
		// The panel lags real progress: fewer todos done than cards ticked.
		const lag =
			(row.cards && row.todos.done < row.cards.done) || ((row.commits ?? 0) > 0 && row.todos.done === 0) ? "⚠ " : "";
		meta.push(`${lag}todos ${row.todos.done}/${row.todos.total}`);
	}
	if (row.subagents && !row.lines?.some(l => l.kind === "subagent")) meta.push(plural(row.subagents, "subagent"));
	if (row.pendingApprovals > 0 && !row.lines?.some(l => l.kind === "approvals"))
		meta.push(plural(row.pendingApprovals, "pending approval"));
	if (row.nextWakeAt !== undefined && row.state !== "running" && !row.lines?.some(l => l.kind === "wake"))
		meta.push(row.nextWakeAt > now ? `wakes in ${formatDuration(row.nextWakeAt - now)}` : "wake due");
	const activity = row.activity?.trim() ? durableBotLine(row.activity.trim()) : undefined;
	// An idle bot's last run reads on its row; a running one's activity is its first sub-line.
	if (activity && row.state !== "running" && row.runStartedAt === undefined)
		return { state, meta: [...meta, activity] };
	return { state, meta, ...(activity ? { activity } : {}) };
}

/** Every bot idle with no activity in the last {@link DURABLE_BOTS_QUIET_MS}. */
export function durableBotsQuiet(rows: readonly BotPanelRow[], now: number): boolean {
	return rows.every(
		row =>
			row.state === "idle" && (row.lastActivityAt === undefined || now - row.lastActivityAt > DURABLE_BOTS_QUIET_MS),
	);
}

/** See the module docs. */
export function DurableBotsHud(props: { readonly model: DurableBotsHudModel }): JSXNode {
	const model = props.model;
	return () => {
		if (model.rows().length === 0) return undefined;
		return (
			<col
				role="omp.hud.durableBots"
				term={{ durableBots: model }}
				onAction={act => {
					if (act === "durableBots.toggle") model.onToggle?.();
					else if (act.startsWith("durableBots.focus=")) model.onFocus?.(act.slice("durableBots.focus=".length));
				}}
			/>
		);
	};
}

export interface DurableBotsFeedDeps {
	/** Bots root. */
	readonly root: string;
	/** One `readdir`: whether any bot exists. */
	anyBots(root: string): Promise<boolean>;
	/** Every bot's row. */
	load(): Promise<BotPanelRow[]>;
}

/** Feeds {@link DurableBotsHudModel.rows}; each refresh costs one `readdir` while no bot exists. */
export class DurableBotsFeed {
	readonly #model: DurableBotsHudModel;
	readonly #deps: DurableBotsFeedDeps;
	#timer: NodeJS.Timeout | undefined;
	#busy = false;

	constructor(model: DurableBotsHudModel, deps: DurableBotsFeedDeps) {
		this.#model = model;
		this.#deps = deps;
	}

	/** Refresh now and every `intervalMs`. */
	start(intervalMs = DURABLE_BOTS_REFRESH_MS): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => void this.refresh(), intervalMs);
		this.#timer.unref();
		void this.refresh();
	}

	dispose(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** One refresh; skipped while the previous one runs. */
	async refresh(): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		try {
			const rows = (await this.#deps.anyBots(this.#deps.root)) ? await this.#deps.load() : [];
			if (rows.length > 0 || this.#model.rows.peek().length > 0) this.#model.rows.set(rows);
		} catch (error) {
			logger.warn("Durable bots refresh failed", { error: String(error) });
		} finally {
			this.#busy = false;
		}
	}
}
