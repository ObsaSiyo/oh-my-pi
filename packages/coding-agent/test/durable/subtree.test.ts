import { describe, expect, it } from "bun:test";
import { buildSubLines, foldSubLines, type SubtreeFacts } from "../../src/durable/subtree";

const NOW = 1_000_000_000;
const MIN = 60_000;

function facts(patch: Partial<SubtreeFacts> = {}): SubtreeFacts {
	return {
		now: NOW,
		running: true,
		warnings: [],
		specs: [],
		subagents: [],
		jobs: [],
		wakes: { queued: 0 },
		routines: [],
		skills: [],
		watchers: [],
		pendingApprovals: 0,
		unreadHandoffs: 0,
		...patch,
	};
}
const texts = (patch: Partial<SubtreeFacts>) => buildSubLines(facts(patch)).map(l => l.text);

describe("sub-lines", () => {
	it("shows starting… before the first event, a message's first words, or the open tool with elapsed time", () => {
		expect(texts({})).toEqual(["▸ starting…"]);
		expect(texts({ message: "Card 03 done,\nmoving on" })).toEqual(["▸ Card 03 done, moving on"]);
		expect(texts({ tool: { name: "bash", args: "bun test test/budget", elapsedMs: 42_000 } })).toEqual([
			"▸ bash  bun test test/budget  · 42s",
		]);
	});

	it("never shows an activity line for an idle bot", () => {
		expect(texts({ running: false, tool: { name: "bash" } })).toEqual([]);
	});

	it("joins every warning on one warning-coloured line", () => {
		const lines = buildSubLines(facts({ warnings: ["old build", "silent 12m", "tests ✘ 2 failing (3m ago)"] }));
		const warn = lines.filter(l => l.kind === "warning");
		expect(warn).toHaveLength(1);
		expect(warn[0]).toMatchObject({ warn: true, text: "⚠ old build · silent 12m · tests ✘ 2 failing (3m ago)" });
	});

	it("nests children under their parent subagent with activity or done, and live cost", () => {
		const lines = buildSubLines(
			facts({
				subagents: [
					{
						id: "Card06Acceptance",
						agent: "task",
						status: "running",
						activity: "writing docs/budgets.md",
						cost: 1.2,
					},
					{ id: "Card06.Helper", parentId: "Card06Acceptance", agent: "explore", status: "completed", cost: 0.05 },
					{ id: "Card05Presentation", agent: "task", status: "completed", cost: 2.1, parentId: "Main" },
				],
			}),
		).filter(l => l.kind === "subagent");
		expect(lines.map(l => [l.depth, l.text])).toEqual([
			[0, "⟳ Card06Acceptance  task · writing docs/budgets.md · $1.20"],
			[1, "○ Card06.Helper  explore · done · $0.050"],
			[0, "○ Card05Presentation  task · done · $2.10"],
		]);
	});

	it("lists running background jobs", () => {
		expect(texts({ running: false, jobs: [{ label: "bun test", status: "running", elapsedMs: 70_000 }] })).toEqual([
			"◷ job  bun test  running · 1m10s",
		]);
	});

	it("words the wake queue for a running bot and the next wake for an idle one, plus routines", () => {
		const wakes = {
			queued: 2,
			nextAt: NOW + 5 * MIN,
			nextPrompt: "Owner decision on the budget envelope wording today",
		};
		expect(texts({ wakes })).toContain('⧗ 2 wakes queued · next: "Owner decision on the budget envelope…"');
		expect(
			texts({ running: false, wakes: { queued: 1, nextAt: NOW + 5 * MIN, nextPrompt: "Built-in notifications" } }),
		).toEqual(['⧗ next wake in 5m: "Built-in notifications"']);
		expect(texts({ running: false, routines: [{ name: "digest", nextAt: NOW + 10 * MIN }] })).toEqual([
			"⧗ routine digest · next in 10m",
		]);
	});

	it("shows the workspace, skills with model and context, watchers and waiting items", () => {
		expect(
			texts({
				running: false,
				workspace: { branch: "feature/cost-awareness", dirty: 3, ahead: 9, lastCommitAt: NOW - 6 * MIN },
			}),
		).toEqual(["⌂ feature/cost-awareness · 3 dirty · ↑9 · last commit 6m ago"]);
		expect(texts({ running: false, skills: ["omp-harness-manager"], model: "Opus", contextPercent: 16.2 })).toEqual([
			"✦ skills: omp-harness-manager · Opus · ctx 16%",
		]);
		expect(
			texts({ running: false, watchers: [{ command: "events --follow", pid: 63114, since: NOW - 20 * MIN }] }),
		).toEqual(["👁 watcher · events --follow · pid 63114 · 20m"]);
		expect(texts({ running: false, pendingApprovals: 2, unreadHandoffs: 1 })).toEqual([
			"✉ 2 pending approvals · 1 unread handoff",
		]);
	});

	it("shows todos with the active and next item, marking lag with ⚠", () => {
		const items = [
			{ content: "Write tests", status: "completed" },
			{ content: "Implement panel", status: "in_progress" },
			{ content: "Document it", status: "pending" },
		];
		expect(texts({ running: false, todos: { items, done: 1, total: 3, lag: false } })).toEqual([
			"☐ todos 1/3 · ⟳ Implement panel · next: Document it",
		]);
		const lag = buildSubLines(facts({ running: false, todos: { items, done: 1, total: 3, lag: true } }));
		expect(lag[0]).toMatchObject({ warn: true, text: expect.stringMatching(/^⚠ todos 1\/3/) });
	});

	it("shows each spec with its status and cards", () => {
		expect(
			texts({
				running: false,
				specs: [{ name: "cost-awareness", status: "approved", cards: { done: 4, total: 6 } }, { name: "notes" }],
			}),
		).toEqual(["§ cost-awareness · approved · cards 4/6", "§ notes"]);
	});

	it("shows the cost ledger (remaining unknown while operations are unknown) and the project ledger", () => {
		expect(texts({ running: false, ledger: { reserved: 1.5, settled: 4.25, unknown: 0, remaining: 3 } })).toEqual([
			"$ ledger · reserved $1.50 · settled $4.25 · 0 unknown · remaining $3.00",
		]);
		expect(texts({ running: false, ledger: { reserved: 0, settled: 1, unknown: 2, remaining: 3 } })).toEqual([
			"$ ledger · reserved $0.0000 · settled $1.00 · 2 unknown · remaining unknown",
		]);
		expect(texts({ running: false, project: { name: "omp", open: 3, closed: 9 } })).toEqual([
			"▤ ledger · omp · cards 3 open/9 closed",
		]);
	});

	it("skips empty sections and keeps the documented order", () => {
		expect(buildSubLines(facts({ running: false }))).toEqual([]);
		const kinds = buildSubLines(
			facts({
				warnings: ["silent 11m"],
				todos: { items: [], done: 0, total: 1, lag: false },
				specs: [{ name: "s" }],
				ledger: { reserved: 0, settled: 0, unknown: 0 },
				project: { name: "p", open: 1, closed: 0 },
				subagents: [{ id: "A", status: "running" }],
				jobs: [{ label: "j", status: "running", elapsedMs: 1 }],
				wakes: { queued: 1, nextAt: NOW + 1, nextPrompt: "x" },
				workspace: { branch: "b", dirty: 0 },
				skills: ["s"],
				watchers: [{ command: "c" }],
				pendingApprovals: 1,
			}),
		).map(l => l.kind);
		expect(kinds).toEqual([
			"activity",
			"warning",
			"todos",
			"spec",
			"ledger",
			"project",
			"subagent",
			"job",
			"wake",
			"workspace",
			"skills",
			"watcher",
			"approvals",
		]);
	});

	it("folds past six lines into a count", () => {
		const lines = buildSubLines(
			facts({
				warnings: ["w"],
				specs: [{ name: "a" }, { name: "b" }, { name: "c" }],
				jobs: [
					{ label: "j", status: "running", elapsedMs: 1 },
					{ label: "k", status: "running", elapsedMs: 1 },
				],
			}),
		);
		expect(lines).toHaveLength(7);
		const { shown, more } = foldSubLines(lines);
		expect([shown.length, more]).toEqual([6, 1]);
		expect(foldSubLines(lines.slice(0, 6)).more).toBe(0);
	});
});
