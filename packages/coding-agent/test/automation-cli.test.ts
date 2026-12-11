import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as localEndpoint from "../src/automation/local-endpoint";
import type { AutomationRequest, AutomationResult } from "../src/automation/local-endpoint";
import { MAX_WAIT_MS } from "../src/automation/observation";
import * as observeControl from "../src/automation/observe-control";
import Automation from "../src/commands/automation";
import * as hosts from "../src/durable/hosts";
import * as durableStore from "../src/durable/store";

const config = { bin: "omp", version: "0.0.0", commands: new Map() };

/** Run `omp automation <argv>` against scripted endpoint replies; capture stdout/stderr and exit code. */
async function runCli(
	argv: string[],
	reply: (request: AutomationRequest, call: number) => AutomationResult<unknown> | Promise<AutomationResult<unknown>>,
) {
	const requests: AutomationRequest[] = [];
	const stdout: string[] = [];
	const stderr: string[] = [];
	spyOn(localEndpoint, "requestAutomation").mockImplementation(async (request: AutomationRequest) => {
		requests.push(request);
		return reply(request, requests.length - 1);
	});
	spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		stdout.push(String(chunk));
		return true;
	});
	spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	});
	process.exitCode = 0;
	let thrown: unknown;
	try {
		await new Automation(argv, config).run();
	} catch (error) {
		thrown = error;
	}
	const exitCode = process.exitCode;
	process.exitCode = 0;
	return { requests, stdout: stdout.join(""), stderr: stderr.join(""), exitCode, thrown };
}

class StopFollow extends Error {}

afterEach(() => {
	mock.restore();
});

describe("omp automation events --follow", () => {
	it("prints a resync line after an expired cursor and continues from the new sequence", async () => {
		const run = await runCli(["events", "--follow", "--after", "3"], (request, call) => {
			if (request.op === "status") return { ok: true, value: { sequence: 9000 } };
			if (call === 0) return { ok: true, value: { expired: true, sequence: 9000 } };
			if (call === 2) return { ok: true, value: { events: [{ sequence: 9001, type: "run_start" }] } };
			throw new StopFollow();
		});
		expect(run.thrown).toBeInstanceOf(StopFollow);
		const lines = run.stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(lines[0]).toEqual({ type: "resync", status: { sequence: 9000 } });
		expect(lines[1]).toEqual({ sequence: 9001, type: "run_start" });
		const eventReads = run.requests.filter(request => request.op === "events");
		expect(eventReads.map(request => ("after" in request ? request.after : undefined))).toEqual([3, 9000, 9001]);
	});

	it("prints the failed JSON result and exits nonzero when the endpoint refuses", async () => {
		const run = await runCli(["events", "--follow", "--after", "0"], () => ({
			ok: false,
			error: "invalid_argument",
			message: "bad cursor",
		}));
		expect(run.thrown).toBeUndefined();
		expect(JSON.parse(run.stdout)).toEqual({ ok: false, error: "invalid_argument", message: "bad cursor" });
		expect(run.exitCode).toBe(1);
	});
});

describe("omp automation request shaping and exit codes", () => {
	it("caps --wait at 30 seconds", async () => {
		const run = await runCli(["events", "--wait", "120"], () => ({ ok: true, value: { events: [] } }));
		expect(run.requests[0]).toMatchObject({ op: "events", waitMs: MAX_WAIT_MS });
		expect(MAX_WAIT_MS).toBe(30_000);
		expect(run.exitCode).toBe(0);
	});

	it("passes --request-id through on changes", async () => {
		const run = await runCli(["queue", "--session", "s1", "--prompt", "go", "--request-id", "k1"], () => ({
			ok: true,
			value: { afterSequence: 1 },
		}));
		expect(run.requests[0]).toEqual({ op: "queue_prompt", sessionId: "s1", prompt: "go", requestId: "k1" });
		expect(run.exitCode).toBe(0);
	});

	it("sends queue --steer as a steering prompt", async () => {
		const run = await runCli(["queue", "--session", "s1", "--steer", "--prompt", "go"], () => ({
			ok: true,
			value: { afterSequence: 1 },
		}));
		expect(run.requests[0]).toEqual({ op: "queue_prompt", sessionId: "s1", prompt: "go", mode: "steer" });
	});

	it("prints the JSON error and exits 1 when the host refuses", async () => {
		const run = await runCli(["abort", "--session", "s1"], () => ({
			ok: false,
			error: "stale_session",
			message: "gone",
		}));
		expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, error: "stale_session" });
		expect(run.exitCode).toBe(1);
	});

	it("reports an unroutable or ambiguous host on stderr with exit 1", async () => {
		const run = await runCli(["status"], () => {
			throw new Error("Several automation endpoints are live; pass --pid (11, 12)");
		});
		expect(run.thrown).toBeUndefined();
		expect(run.stderr).toContain("pass --pid (11, 12)");
		expect(run.stdout).toBe("");
		expect(run.exitCode).toBe(1);
	});

	it("routes to the --pid host", async () => {
		const spy = await runCli(["status", "--pid", "42"], () => ({ ok: true, value: {} }));
		expect(spy.exitCode).toBe(0);
		expect(localEndpoint.requestAutomation).toHaveBeenCalledWith({ op: "status" }, { pid: 42 });
	});
});

describe("omp automation --bot and merged approvals", () => {
	const bot = { id: "b-1", name: "triage" };
	const stubBot = (host: { pid: number; sessionId: string } | undefined) => {
		spyOn(durableStore, "openBotStore").mockReturnValue({
			get: async (key: string) => (key === bot.name || key === bot.id ? bot : undefined),
		} as unknown as ReturnType<typeof durableStore.openBotStore>);
		spyOn(hosts, "botHost").mockImplementation(async id => (id === bot.id ? host : undefined));
	};

	it("routes endpoint actions to the bot's host pid and session", async () => {
		stubBot({ pid: 77, sessionId: "bot-session" });
		const run = await runCli(["queue", "--bot", "triage", "--prompt", "go"], () => ({ ok: true, value: {} }));
		expect(run.exitCode).toBe(0);
		expect(localEndpoint.requestAutomation).toHaveBeenCalledWith(
			{ op: "queue_prompt", sessionId: "bot-session", prompt: "go" },
			{ pid: 77 },
		);
	});

	it("refuses a bot that is not running without contacting any host", async () => {
		stubBot(undefined);
		const run = await runCli(["status", "--bot", "triage"], () => ({ ok: true, value: {} }));
		expect(run.requests).toEqual([]);
		expect(run.stderr).toContain("not running");
		expect(run.exitCode).toBe(1);
	});

	it("lists live and pending inbox approvals once each, inbox alone without a host", async () => {
		const record = (approvalId: string, state: string) => ({
			approvalId,
			kind: "bot:routine",
			title: "t",
			effect: "e",
			createdAt: 1,
			timeoutMs: 10,
			state,
			botId: bot.id,
		});
		spyOn(observeControl, "listBotApprovals").mockResolvedValue([
			record("in-1", "pending"),
			record("in-2", "approved"),
			record("live-dup", "pending"),
		] as never);
		const live = { ...record("live-dup", "pending"), kind: "bot:routine" };
		const both = await runCli(["approvals"], () => ({ ok: true, value: { approvals: [live] } }));
		expect(JSON.parse(both.stdout).value.approvals.map((a: { approvalId: string }) => a.approvalId)).toEqual([
			"live-dup",
			"in-1",
		]);
		mock.restore();
		spyOn(observeControl, "listBotApprovals").mockResolvedValue([record("in-1", "pending")] as never);
		const offline = await runCli(["approvals"], () => {
			throw new Error("No interactive omp session publishes an automation endpoint");
		});
		expect(offline.exitCode).toBe(0);
		expect(JSON.parse(offline.stdout).value.approvals.map((a: { approvalId: string }) => a.approvalId)).toEqual([
			"in-1",
		]);
	});
});
