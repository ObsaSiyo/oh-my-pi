import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ObservationJournal } from "../src/automation/observation";
import type { ApprovalOutcome, ObservationContext } from "../src/automation/observe-context";
import { createTraceLogsObservation } from "../src/automation/observe-trace-logs";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentSession } from "../src/session/agent-session";
import { RequestMonitor } from "../src/session/request-trace";

const dirs: string[] = [];
beforeEach(() => AgentRegistry.resetGlobalForTests());
afterEach(() => {
	AgentRegistry.resetGlobalForTests();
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
		expect(fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".trace.jsonl")) : []).toEqual([]);
	});

	it("refuses a cap too small to hold the capture's start and end records, before asking", async () => {
		const { module, approvals } = setup();
		for (const maxBytes of [1, 4095]) {
			expect(await module.ops.trace_capture.handler({ action: "start", maxBytes })).toMatchObject({
				ok: false,
				error: "invalid_argument",
			});
		}
		expect(approvals).toEqual([]);
		expect(await module.ops.trace_capture.handler({ action: "start", maxBytes: 4096 })).toMatchObject({ ok: true });
	});

	it("stops capture at the size limit with capture_end", async () => {
		const { module, requests, journal } = setup();
		const started = await module.ops.trace_capture.handler({ action: "start", maxBytes: 4096 });
		expect(started).toMatchObject({ ok: true, value: { bodiesIncluded: true } });
		const file = String((started as { value: { file: string } }).value.file);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		requests.begin(model).recordPayload({ messages: ["z".repeat(5000)] });
		const lines = fs
			.readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		expect(lines.at(-1)).toMatchObject({ type: "capture_end", reason: "size_limit" });
		expect(module.status?.()).toEqual({ traceCapture: null });
		expect(journal.events(0, 10, 0)).toBeDefined();
		// A stop after the capture ended on its own reports how it ended.
		const stop = await module.ops.trace_capture.handler({ action: "stop" });
		expect(stop).toMatchObject({ ok: true, value: { file, reason: "size_limit", alreadyStopped: true } });
		// Further stops keep reporting the ended capture until a new one starts.
		const again = await module.ops.trace_capture.handler({ action: "stop" });
		expect(again).toMatchObject({ ok: true, value: { alreadyStopped: true } });
	});

	it("writes each capture to its own file", async () => {
		const { module } = setup();
		const first = (await module.ops.trace_capture.handler({ action: "start" })) as { value: { file: string } };
		await module.ops.trace_capture.handler({ action: "stop" });
		const second = (await module.ops.trace_capture.handler({ action: "start" })) as { value: { file: string } };
		await module.ops.trace_capture.handler({ action: "stop" });
		expect(second.value.file).not.toBe(first.value.file);
		const starts = fs
			.readFileSync(second.value.file, "utf8")
			.trim()
			.split("\n")
			.filter(line => JSON.parse(line).type === "capture_start");
		expect(starts).toHaveLength(1);
		const stop = await module.ops.trace_capture.handler({ action: "stop" });
		expect(stop).toMatchObject({ ok: false, error: "invalid_operation" });
	});

	it("captures request payloads and response frames, redacted, and only while capturing", async () => {
		const { module, requests } = setup();
		const before = requests.begin(model);
		before.recordPayload({ messages: ["not captured"] });
		const started = (await module.ops.trace_capture.handler({ action: "start" })) as { value: { file: string } };
		const trace = requests.begin(model);
		trace.recordPayload({ messages: [{ role: "user", content: "hello" }], api_key: "sk-ant-api03-secret" });
		const hooks = trace.instrument({});
		hooks.onSseEvent?.({ event: "content_block_delta", data: '{"text":"hi"}', raw: [] });
		hooks.onSseEvent?.({ event: null, data: "", raw: [], comment: "keep-alive" });
		await module.ops.trace_capture.handler({ action: "stop" });
		trace.recordPayload({ messages: ["after stop"] });
		const bodies = fs
			.readFileSync(started.value.file, "utf8")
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

	it("redacts credential response headers in captured traces", async () => {
		const { module, requests } = setup();
		const started = (await module.ops.trace_capture.handler({ action: "start" })) as { value: { file: string } };
		const trace = requests.begin(model);
		trace.instrument({}).onResponse?.({
			status: 200,
			headers: {
				Authorization: "Bearer sk-ant-api03-header-secret",
				"X-Api-Key": "plain-key-value",
				Cookie: "session=abc123",
				"Set-Cookie": "sid=def456",
				"Request-Id": "req_1",
			},
		} as never);
		trace.end();
		await module.ops.trace_capture.handler({ action: "stop" });
		const text = fs.readFileSync(started.value.file, "utf8");
		for (const secret of ["header-secret", "plain-key-value", "abc123", "def456"]) expect(text).not.toContain(secret);
		const records = text
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.type === "response" || record.type === "request");
		expect(records).toHaveLength(2);
		for (const record of records) {
			expect(record.headers).toMatchObject({
				authorization: "[redacted]",
				"x-api-key": "[redacted]",
				"request-id": "req_1",
			});
			expect(record.headers.cookie).toBe("[redacted]");
		}
	});

	// Swept over a range of caps so some leave room for the next body but not for capture_end.
	it("holds the size cap across the session's and a subagent's bodies, ending the capture once", async () => {
		for (let maxBytes = 4_096; maxBytes <= 5_096; maxBytes += 50) {
			AgentRegistry.resetGlobalForTests();
			const { module, requests, journal } = setup();
			const subRequests = new RequestMonitor();
			AgentRegistry.global().register({
				id: "Sub",
				displayName: "Sub",
				kind: "sub",
				parentId: "Main",
				session: { requests: subRequests } as never,
				sessionFile: undefined,
				status: "running",
				history: { rootSessionId: "s1", directCost: 0 },
			} as never);
			const started = (await module.ops.trace_capture.handler({ action: "start", maxBytes })) as {
				value: { file: string };
			};
			const main = requests.begin(model);
			const sub = subRequests.begin(model);
			for (let i = 0; i < 20; i++) {
				main.recordPayload({ messages: [`main ${i} ${"x".repeat(300)}`] });
				sub.recordPayload({ messages: [`sub ${i} ${"y".repeat(300)}`] });
			}
			const text = fs.readFileSync(started.value.file, "utf8");
			const records = text
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect({ maxBytes, bytes: Buffer.byteLength(text) <= maxBytes }).toEqual({ maxBytes, bytes: true });
			expect(records.filter(record => record.type === "capture_end")).toEqual([
				expect.objectContaining({ reason: "size_limit" }),
			]);
			expect(records.at(-1)).toMatchObject({ type: "capture_end" });
			const bodies = records.filter(record => record.type === "body");
			expect(bodies.some(record => record.subagentId === "Sub")).toBe(true);
			expect(bodies.some(record => record.subagentId === undefined)).toBe(true);
			const polled = await journal.events(0, 50, 0);
			if (polled.kind !== "events") throw new Error("journal expired");
			expect(polled.events.filter(event => event.type === "trace_capture").map(event => event.data)).toEqual([
				expect.objectContaining({ state: "started" }),
				expect.objectContaining({ state: "stopped", reason: "size_limit" }),
			]);
			expect(await module.ops.trace_capture.handler({ action: "stop" })).toMatchObject({
				ok: true,
				value: { reason: "size_limit", bytes: Buffer.byteLength(text), alreadyStopped: true },
			});
		}
	});
});
