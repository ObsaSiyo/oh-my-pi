import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AutomationHostController,
	type AutomationResult,
	handleAutomationRequest,
	RequestDedupe,
} from "../src/automation/local-endpoint";
import { appendObservationEvent, ObservationJournal, readObservationEvents } from "../src/automation/observation";

const dirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-observation-"));
	dirs.push(dir);
	return dir;
}

// Journals stamp `OMP_BOT_ID` into ids; a bot running this suite must not change the expected ids.
let savedBotId: string | undefined;
beforeEach(() => {
	savedBotId = process.env.OMP_BOT_ID;
	delete process.env.OMP_BOT_ID;
});

afterEach(() => {
	if (savedBotId === undefined) delete process.env.OMP_BOT_ID;
	else process.env.OMP_BOT_ID = savedBotId;
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("observation journal", () => {
	it("tags a bot host's events with its bot id and continues the file sequence offline", () => {
		const dir = tempDir();
		const host = new ObservationJournal("s1", { dir, botId: "bot-a", now: () => 1 });
		host.emit("run_start", undefined, { runId: "r1" }, { key: "run:r1", state: "open" });
		const offline = appendObservationEvent(
			"s1",
			"wake_due",
			{ apiKey: "sk-secret-value-1234567890" },
			{ botId: "bot-a" },
			{ dir, now: () => 2 },
		);
		expect(offline).toMatchObject({ sequence: 2, sessionId: "s1", ids: { botId: "bot-a" } });
		appendObservationEvent("other", "wake_due", undefined, { botId: "bot-b" }, { dir, now: () => 3 });
		const events = readObservationEvents({ dir, botId: "bot-a" });
		expect(events.map(e => [e.type, e.ids])).toEqual([
			["run_start", { runId: "r1", botId: "bot-a" }],
			["wake_due", { botId: "bot-a" }],
		]);
		expect(JSON.stringify(events)).not.toContain("sk-secret-value");
	});

	it("an offline append that rotates keeps open host work so a later host reports it interrupted", async () => {
		const dir = tempDir();
		const host = new ObservationJournal("s1", { dir });
		host.emit("run_start", undefined, { runId: "r1" }, { key: "run:r1", state: "open" });
		appendObservationEvent("s1", "wake_due", { pad: "x".repeat(400) }, undefined, { dir, maxJournalBytes: 300 });
		const next = new ObservationJournal("s1", { dir });
		const page = await next.events(0);
		expect(page.kind === "events" ? page.events.map(e => [e.type, e.ids]) : []).toEqual([
			["interrupted", { runId: "r1" }],
		]);
	});

	it("orders events and expires cursors older than the ring floor", async () => {
		const journal = new ObservationJournal("s1", { dir: null, ringSize: 3 });
		for (let i = 0; i < 5; i++) journal.emit("tick", { i });
		const expired = await journal.events(1);
		expect(expired).toEqual({ kind: "expired", sequence: 5, floor: 2 });
		const page = await journal.events(2);
		expect(page.kind === "events" ? page.events.map(event => event.sequence) : []).toEqual([3, 4, 5]);
	});

	it("marks work a previous host left open as interrupted and uncertain", () => {
		const dir = tempDir();
		const first = new ObservationJournal("s1", { dir });
		first.emit("run_start", undefined, { runId: "r1" }, { key: "run:r1", state: "open" });
		first.emit("tool_start", undefined, { toolCallId: "t1" }, { key: "tool:t1", state: "open" });
		first.emit("tool_end", undefined, { toolCallId: "t1" }, { key: "tool:t1", state: "closed" });
		// The process dies here: no close().
		const second = new ObservationJournal("s1", { dir });
		expect(second.openKeys()).toEqual([]);
		return second.events(0).then(page => {
			const events = page.kind === "events" ? page.events : [];
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({
				type: "interrupted",
				ids: { runId: "r1" },
				data: { openedType: "run_start", reason: "previous_host_ended", uncertain: true },
			});
		});
	});

	it("closes open work and announces a session switch", async () => {
		const journal = new ObservationJournal("s1", { dir: null });
		journal.emit("run_start", undefined, { runId: "r1" }, { key: "run:r1", state: "open" });
		journal.switchSession("s2");
		const page = await journal.events(1);
		const events = page.kind === "events" ? page.events : [];
		expect(events.map(event => [event.type, event.sessionId])).toEqual([
			["interrupted", "s1"],
			["session_switched", "s2"],
		]);
		expect(journal.openKeys()).toEqual([]);
	});

	it("redacts credentials before an event is kept", async () => {
		const journal = new ObservationJournal("s1", { dir: null });
		journal.emit("notice", { headers: { authorization: "Bearer abc" }, apiKey: "plain" });
		const page = await journal.events(0);
		const data = page.kind === "events" ? page.events[0]?.data : undefined;
		expect(data).toEqual({ headers: { authorization: "[redacted]" }, apiKey: "[redacted]" });
	});

	it("keeps the on-disk journal owner-only and rotates it at the cap", () => {
		const dir = tempDir();
		const journal = new ObservationJournal("s1", { dir, maxJournalBytes: 400 });
		for (let i = 0; i < 10; i++) journal.emit("tick", { text: "x".repeat(60) });
		const file = path.join(dir, "s1.jsonl");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(fs.existsSync(`${file}.1`)).toBe(true);
		expect(fs.statSync(file).size).toBeLessThanOrEqual(400);
	});

	it("still reports work opened before a rotation as interrupted after a crash", async () => {
		const dir = tempDir();
		const first = new ObservationJournal("s1", { dir, maxJournalBytes: 400 });
		first.emit("run_start", undefined, { runId: "r1" }, { key: "run:r1", state: "open" });
		for (let i = 0; i < 10; i++) first.emit("tick", { text: "x".repeat(60) });
		// The process dies here: no close().
		const second = new ObservationJournal("s1", { dir, maxJournalBytes: 400 });
		const page = await second.events(0);
		const events = page.kind === "events" ? page.events : [];
		expect(events.map(event => [event.type, event.ids?.runId])).toEqual([["interrupted", "r1"]]);
	});

	it("caps the journal file in bytes, not characters", () => {
		const dir = tempDir();
		const journal = new ObservationJournal("s1", { dir, maxJournalBytes: 400 });
		for (let i = 0; i < 10; i++) journal.emit("tick", { text: "é".repeat(60) });
		expect(fs.statSync(path.join(dir, "s1.jsonl")).size).toBeLessThanOrEqual(400);
	});
});

describe("observation op routing", () => {
	function controller(ops: AutomationHostController["observe"]): AutomationHostController {
		const status = { pid: 1, sessionId: "s1", loop: null, scheduled: [], goal: null };
		const unused = async (): Promise<AutomationResult<never>> => ({ ok: false, error: "unavailable", message: "" });
		return {
			sessionId: () => "s1",
			status: () => status,
			startLoop: unused,
			stopLoop: () => status,
			addSchedule: unused,
			cancelSchedule: () => false,
			queuePrompt: unused,
			removeQueued: () => false,
			setGoal: unused,
			pauseGoal: unused,
			resumeGoal: unused,
			clearGoal: unused,
			observe: ops,
		};
	}

	it("binds session ops to the shown session and replays a repeated requestId", async () => {
		let calls = 0;
		const host = controller({
			subagents: { handler: () => ({ ok: true, value: "read" }) },
			abort: {
				session: true,
				handler: () => {
					calls++;
					return { ok: true, value: calls };
				},
			},
		});
		const dedupe = new RequestDedupe();
		expect(await handleAutomationRequest(host, { op: "subagents" }, dedupe)).toEqual({ ok: true, value: "read" });
		expect(await handleAutomationRequest(host, { op: "abort", sessionId: "old" }, dedupe)).toMatchObject({
			ok: false,
			error: "stale_session",
		});
		const first = await handleAutomationRequest(host, { op: "abort", sessionId: "s1", requestId: "k" }, dedupe);
		const retry = await handleAutomationRequest(host, { op: "abort", sessionId: "s1", requestId: "k" }, dedupe);
		expect([first, retry, calls]).toEqual([{ ok: true, value: 1 }, { ok: true, value: 1 }, 1]);
		expect(await handleAutomationRequest(host, { op: "nope" }, dedupe)).toMatchObject({ error: "invalid_operation" });
	});
});
