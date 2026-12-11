/**
 * Sub-lines under a Durable bot row, as a pure function of the facts the panel gathered. Sections,
 * in order, each skipped when empty: current activity, one warning line, todos, specs, ledgers,
 * subagents (nested under their parent), background jobs, wake queue, workspace, skills/model/context,
 * watchers, pending approvals and unread handoffs.
 */
import { formatDuration } from "@oh-my-pi/pi-utils";
import { formatCost } from "../modes/view-model/overlays/agent-hub-renderer";

export type SubLineKind =
	| "activity"
	| "warning"
	| "todos"
	| "spec"
	| "ledger"
	| "project"
	| "subagent"
	| "job"
	| "wake"
	| "workspace"
	| "skills"
	| "watcher"
	| "approvals";

export interface SubLine {
	kind: SubLineKind;
	/** Icon glyph, already in `text`. */
	icon: string;
	text: string;
	/** 0 under the bot row, 1 nested under the previous depth-0 subagent line. */
	depth: 0 | 1;
	/** Painted in the warning colour. */
	warn?: boolean;
}

export interface ToolFact {
	name: string;
	args?: string;
	elapsedMs?: number;
}

export interface SubagentFact {
	id: string;
	parentId?: string;
	agent?: string;
	status: string;
	activity?: string;
	cost?: number;
}

export interface TodoFact {
	content: string;
	status: string;
}

export interface SubtreeFacts {
	now: number;
	running: boolean;
	/** Current activity while running. */
	tool?: ToolFact;
	message?: string;
	warnings: string[];
	todos?: { items: TodoFact[]; done: number; total: number; lag: boolean };
	specs: Array<{ name: string; status?: string; cards?: { done: number; total: number } }>;
	ledger?: { reserved: number; settled: number; unknown: number; remaining?: number };
	project?: { name: string; open: number; closed: number };
	subagents: SubagentFact[];
	jobs: Array<{ label: string; status: string; elapsedMs: number }>;
	wakes: { queued: number; nextAt?: number; nextPrompt?: string };
	routines: Array<{ name: string; nextAt: number }>;
	workspace?: { branch?: string; dirty: number; ahead?: number; lastCommitAt?: number };
	skills: string[];
	model?: string;
	contextPercent?: number;
	watchers: Array<{ command: string; pid?: number; since?: number }>;
	pendingApprovals: number;
	unreadHandoffs: number;
}

const ARGS_CHARS = 40;
const PROMPT_WORDS = 6;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
function clip(text: string, max: number): string {
	const line = oneLine(text);
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/** `42s`, `1m10s`, `6m`: whole seconds under a minute, else the shared duration format. */
const age = (ms: number): string => (ms < 60_000 ? `${Math.floor(Math.max(0, ms) / 1000)}s` : formatDuration(ms));
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** First words of a prompt, quoted: `"Owner decision…"`. */
export function firstWords(text: string, words = PROMPT_WORDS): string {
	const parts = oneLine(text).split(" ");
	return `"${parts.slice(0, words).join(" ")}${parts.length > words ? "…" : ""}"`;
}

function subagentIcon(status: string): string {
	if (status === "failed" || status === "cancelled" || status === "aborted") return "✘";
	if (status === "running" || status === "started") return "⟳";
	return "○";
}

function subagentText(a: SubagentFact): string {
	const live = a.status === "running" || a.status === "started";
	const doing = live ? (a.activity ?? "working") : a.status === "completed" ? "done" : a.status;
	const tail = [a.agent ?? "", doing, ...(a.cost !== undefined ? [formatCost(a.cost)] : [])]
		.filter(Boolean)
		.join(" · ");
	return `${subagentIcon(a.status)} ${a.id}  ${tail}`;
}

/** Every sub-line in section order; unfolded. */
export function buildSubLines(f: SubtreeFacts): SubLine[] {
	const out: SubLine[] = [];
	const add = (kind: SubLineKind, icon: string, text: string, extra: Partial<SubLine> = {}): void => {
		out.push({ kind, icon, text: `${icon} ${text}`, depth: 0, ...extra });
	};
	// 1. Current activity (a run in flight only; an idle bot's last run is on its row).
	if (f.running) {
		if (f.tool) {
			const elapsed = f.tool.elapsedMs !== undefined ? `  · ${age(f.tool.elapsedMs)}` : "";
			add("activity", "▸", `${f.tool.name}${f.tool.args ? `  ${clip(f.tool.args, ARGS_CHARS)}` : ""}${elapsed}`);
		} else add("activity", "▸", f.message ? clip(f.message, 80) : "starting…");
	}
	// 2. One warning line.
	if (f.warnings.length > 0) add("warning", "⚠", f.warnings.join(" · "), { warn: true });
	// 10. Todos.
	if (f.todos && f.todos.total > 0) {
		const active = f.todos.items.find(t => t.status === "in_progress");
		const next = f.todos.items.find(t => t.status === "pending");
		const parts = [`todos ${f.todos.done}/${f.todos.total}`];
		if (active) parts.push(`⟳ ${clip(active.content, 50)}`);
		if (next) parts.push(`next: ${clip(next.content, 50)}`);
		add("todos", f.todos.lag ? "⚠" : "☐", parts.join(" · "), f.todos.lag ? { warn: true } : {});
	}
	// 11. Specs.
	for (const spec of f.specs) {
		const parts = [
			spec.name,
			...(spec.status ? [spec.status] : []),
			...(spec.cards ? [`cards ${spec.cards.done}/${spec.cards.total}`] : []),
		];
		add("spec", "§", parts.join(" · "));
	}
	// 12. Ledgers.
	if (f.ledger) {
		const l = f.ledger;
		const parts = [
			"ledger",
			`reserved ${formatCost(l.reserved)}`,
			`settled ${formatCost(l.settled)}`,
			`${l.unknown} unknown`,
		];
		if (l.remaining !== undefined) parts.push(`remaining ${l.unknown > 0 ? "unknown" : formatCost(l.remaining)}`);
		add("ledger", "$", parts.join(" · "));
	}
	if (f.project)
		add("project", "▤", `ledger · ${f.project.name} · cards ${f.project.open} open/${f.project.closed} closed`);
	// 3. Subagents, nested under their parent.
	const ids = new Set(f.subagents.map(a => a.id));
	const children = new Map<string, SubagentFact[]>();
	const roots: SubagentFact[] = [];
	for (const a of f.subagents) {
		if (a.parentId && ids.has(a.parentId) && a.parentId !== a.id) {
			const list = children.get(a.parentId) ?? [];
			list.push(a);
			children.set(a.parentId, list);
		} else roots.push(a);
	}
	const walk = (list: SubagentFact[], depth: 0 | 1, seen: Set<string>): void => {
		for (const a of list) {
			if (seen.has(a.id)) continue;
			seen.add(a.id);
			out.push({ kind: "subagent", icon: subagentIcon(a.status), text: subagentText(a), depth });
			walk(children.get(a.id) ?? [], 1, seen);
		}
	};
	walk(roots, 0, new Set());
	// 4. Jobs.
	for (const j of f.jobs) add("job", "◷", `job  ${clip(j.label, 40)}  ${j.status} · ${age(j.elapsedMs)}`);
	// 5. Wake queue and routines.
	if (f.wakes.queued > 0) {
		const next = f.wakes.nextPrompt ? firstWords(f.wakes.nextPrompt) : undefined;
		if (f.running) add("wake", "⧗", `${plural(f.wakes.queued, "wake")} queued${next ? ` · next: ${next}` : ""}`);
		else if (f.wakes.nextAt !== undefined)
			add(
				"wake",
				"⧗",
				f.wakes.nextAt > f.now
					? `next wake in ${age(f.wakes.nextAt - f.now)}${next ? `: ${next}` : ""}`
					: `wake due${next ? `: ${next}` : ""}`,
			);
	}
	for (const r of f.routines)
		add("wake", "⧗", `routine ${r.name} · ${r.nextAt > f.now ? `next in ${age(r.nextAt - f.now)}` : "due"}`);
	// 6. Workspace.
	if (f.workspace && (f.workspace.branch || f.workspace.dirty > 0)) {
		const w = f.workspace;
		const parts = [
			...(w.branch ? [w.branch] : []),
			`${w.dirty} dirty`,
			...(w.ahead ? [`↑${w.ahead}`] : []),
			...(w.lastCommitAt !== undefined ? [`last commit ${age(f.now - w.lastCommitAt)} ago`] : []),
		];
		add("workspace", "⌂", parts.join(" · "));
	}
	// 7. Skills, model, context.
	const meta = [
		...(f.skills.length > 0 ? [`skills: ${f.skills.join(", ")}`] : []),
		...(f.model ? [f.model] : []),
		...(f.contextPercent !== undefined ? [`ctx ${Math.round(f.contextPercent)}%`] : []),
	];
	if (meta.length > 0) add("skills", "✦", meta.join(" · "));
	// 8. Watchers and controllers.
	for (const w of f.watchers) {
		const parts = [
			"watcher",
			clip(w.command, 40),
			...(w.pid !== undefined ? [`pid ${w.pid}`] : []),
			...(w.since !== undefined ? [age(f.now - w.since)] : []),
		];
		add("watcher", "👁", parts.join(" · "));
	}
	// 9. Approvals and handoffs.
	const waiting = [
		...(f.pendingApprovals > 0 ? [plural(f.pendingApprovals, "pending approval")] : []),
		...(f.unreadHandoffs > 0 ? [plural(f.unreadHandoffs, "unread handoff")] : []),
	];
	if (waiting.length > 0) add("approvals", "✉", waiting.join(" · "));
	return out;
}

/** Sub-lines a row shows before folding the rest into `… n more (/bots <name>)`. */
export const SUBLINE_LIMIT = 6;

/** The first {@link SUBLINE_LIMIT} lines and how many were folded away. */
export function foldSubLines(lines: readonly SubLine[], limit = SUBLINE_LIMIT): { shown: SubLine[]; more: number } {
	return { shown: lines.slice(0, limit), more: Math.max(0, lines.length - limit) };
}
