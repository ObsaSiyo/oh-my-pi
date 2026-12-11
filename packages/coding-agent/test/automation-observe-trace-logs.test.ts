import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ObservationJournal } from "../src/automation/observation";
import type { ApprovalOutcome, ObservationContext } from "../src/automation/observe-context";
import { createTraceLogsObservation } from "../src/automation/observe-trace-logs";
import type { AgentSession } from "../src/session/agent-session";
import { RequestMonitor } from "../src/session/request-trace";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(outcome: ApprovalOutcome = "ok") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-trace-logs-"));
	dirs.push(dir);
	const requests = new RequestMonitor();
	const journal = new ObservationJournal("s1", { dir: null });
	const approvals: string[] = [];
	const ctx: ObservationContext = {
		journal,
		session: () =>
			({
				requests,
				sessionFile: undefined,
				sessionManager: { getSessionId: () => "s1" },
			}) as unknown as AgentSession,
		sessionId: () => "s1",
		approve: async kind => {
			approvals.push(kind);
			return outcome;
		},
		interrupt: async () => ({ wasStreaming: false, stopped: [] }),
	};
	const logFile = path.join(dir, "omp.log");
	const module = createTraceLogsObservation(ctx, { logFile: () => logFile, captureDir: dir });
	return { dir, requests, journal, approvals, module, logFile };
}

const model = { provider: "anthropic", id: "claude", baseUrl: "https://api.example.com" } as unknown as Model;

describe("trace logs observation", () => {
	it("tails the log filtered by level, since, pid and session, bounded and redacted", async () => {
		const { module, logFile } = setup();
		const line = (level: string, at: number, extra: Record<string, unknown> = {}) =>
			JSON.stringify({ timestamp: new Date(at).toISOString(), level, pid: process.pid, message: "m", ...extra });
		fs.writeFileSync(
			logFile,
			[
				line("error", 1_000),
				line("info", 2_000),
				line("debug", 3_000),
				line("error", 4_000, { pid: process.pid + 1 }),
				line("warn", 5_000, { sessionId: "other" }),
				line("warn", 6_000, { sessionId: "s1", apiKey: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }),
				line("error", 7_000, { message: "x".repeat(5000) }),
				"not json",
			].join("\n"),
		);
		const result = await module.ops.logs.handler({ level: "info", since: 1_500 });
		if (!result.ok) throw new Error(result.message);
		const value = result.value as { lines: { at: number; text: string; truncated: boolean }[] };
		expect(value.lines.map(l => l.at)).toEqual([2_000, 6_000, 7_000]);
		expect(value.lines[1].text).not.toContain("sk-ant-api03");
		expect(value.lines[2].truncated).toBe(true);
		expect(value.lines[2].text.length).toBe(2000);
		const limited = await module.ops.logs.handler({ limit: 1 });
		expect(limited.ok && (limited.value as { lines: unknown[] }).lines.length).toBe(1);
		expect((await module.ops.logs.handler({ limit: 501 })).ok).toBe(false);
	});

	it("refuses to start capture when the host denies it", async () => {
		const { module, approvals, dir } = setup("denied");
		const result = await module.ops.trace_capture.handler({ action: "start" });
		expect(result).toMatchObject({ ok: false, error: "denied" });
		expect(approvals).toEqual(["trace_capture"]);
		expect(fs.existsSync(path.join(dir, "s1.trace.jsonl"))).toBe(false);
	});

	it("stops capture at the size limit with capture_end", async () => {
		const { module, requests, dir, journal } = setup();
		const started = await module.ops.trace_capture.handler({ action: "start", maxBytes: 200 });
		expect(started).toMatchObject({ ok: true, value: { bodiesIncluded: true } });
		const file = path.join(dir, "s1.trace.jsonl");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		requests.begin(model).end();
		const lines = fs
			.readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		expect(lines.at(-1)).toMatchObject({ type: "capture_end", reason: "size_limit" });
		expect(module.status?.()).toEqual({ traceCapture: null });
		expect(journal.events(0, 10, 0)).toBeDefined();
		const stop = await module.ops.trace_capture.handler({ action: "stop" });
		expect(stop.ok).toBe(false);
	});

	it("captures request payloads and response frames, redacted, and only while capturing", async () => {
		const { module, requests, dir } = setup();
		const before = requests.begin(model);
		before.recordPayload({ messages: ["not captured"] });
		await module.ops.trace_capture.handler({ action: "start" });
		const trace = requests.begin(model);
		trace.recordPayload({ messages: [{ role: "user", content: "hello" }], api_key: "sk-ant-api03-secret" });
		const hooks = trace.instrument({});
		hooks.onSseEvent?.({ event: "content_block_delta", data: '{"text":"hi"}', raw: [] });
		hooks.onSseEvent?.({ event: null, data: "", raw: [], comment: "keep-alive" });
		await module.ops.trace_capture.handler({ action: "stop" });
		trace.recordPayload({ messages: ["after stop"] });
		const bodies = fs
			.readFileSync(path.join(dir, "s1.trace.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.type === "body");
		expect(bodies.map(record => [record.traceId, record.kind])).toEqual([
			[trace.id, "request"],
			[trace.id, "response_frame"],
		]);
		expect(bodies[0].body).toContain("hello");
		expect(bodies[0].body).not.toContain("sk-ant-api03-secret");
		expect(bodies[1]).toMatchObject({ event: "content_block_delta", body: '{"text":"hi"}', truncated: false });
	});
});
