/**
 * Contract: the local automation endpoint authenticates by its owner-only metadata, binds every change to the
 * session it names, refuses unbounded loops, and routes approved requests to the host controller.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import {
	type AutomationHostController,
	type AutomationStatus,
	listAutomationHosts,
	publishAutomationEndpoint,
	requestAutomation,
} from "@oh-my-pi/pi-coding-agent/automation/local-endpoint";
import type { LoopLimitConfig } from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import type { LoopConditionConfig } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/loop";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeHost() {
	let sessionId = "session-a";
	const loops: { prompt: string; limit: LoopLimitConfig; condition?: LoopConditionConfig }[] = [];
	const goals: string[] = [];
	const scheduled: { id: number; text: string; dueAt: number }[] = [];
	let approve = true;
	const queued: string[] = [];
	const status = (): AutomationStatus => ({
		pid: process.pid,
		sessionId,
		loop: null,
		scheduled: [...scheduled],
		goal: null,
	});
	const controller: AutomationHostController = {
		sessionId: () => sessionId,
		status,
		startLoop: async (prompt, limit, condition) => {
			if (!approve) return { ok: false, error: "denied", message: "no" };
			loops.push(condition ? { prompt, limit, condition } : { prompt, limit });
			return { ok: true, value: status() };
		},
		stopLoop: status,
		addSchedule: async (text, when) => {
			const prompt = { id: scheduled.length + 1, text, dueAt: when === "1m" ? 60_000 : 0 };
			scheduled.push(prompt);
			return { ok: true, value: prompt };
		},
		cancelSchedule: id => {
			const index = scheduled.findIndex(prompt => prompt.id === id);
			if (index < 0) return false;
			scheduled.splice(index, 1);
			return true;
		},
		queuePrompt: async prompt => {
			if (!approve) return { ok: false, error: "denied", message: "no" };
			queued.push(prompt);
			return { ok: true, value: { admission: "queued", afterSequence: 0 } };
		},
		removeQueued: (prompt, queue) => {
			const index = queue === "followUp" ? queued.indexOf(prompt) : -1;
			if (index < 0) return false;
			queued.splice(index, 1);
			return true;
		},
		setGoal: async objective => {
			goals.push(objective);
			return { ok: true, value: status() };
		},
		pauseGoal: async () => ({ ok: true, value: status() }),
		resumeGoal: async () => ({ ok: true, value: status() }),
		clearGoal: async () => ({ ok: true, value: status() }),
	};
	return {
		controller,
		loops,
		scheduled,
		queued,
		goals,
		switchSession: (next: string) => (sessionId = next),
		deny: () => (approve = false),
	};
}

async function publish(host = fakeHost()) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-automation-"));
	dirs.push(dir);
	const publication = await publishAutomationEndpoint(host.controller, { dir });
	return { dir, host, publication };
}

describe("local automation endpoint", () => {
	it("reports status and routes a bounded loop start for the named session", async () => {
		const { dir, host, publication } = await publish();
		try {
			const status = await requestAutomation({ op: "status" }, { dir });
			expect(status).toEqual({
				ok: true,
				value: { pid: process.pid, sessionId: "session-a", loop: null, scheduled: [], goal: null },
			});

			const started = await requestAutomation(
				{ op: "loop_start", sessionId: "session-a", prompt: " run checks ", iterations: 3 },
				{ dir },
			);
			expect(started.ok).toBe(true);
			expect(host.loops).toEqual([{ prompt: "run checks", limit: { kind: "iterations", iterations: 3 } }]);
		} finally {
			await publication.close();
		}
	});

	it("queues a prompt only for the named session and after approval", async () => {
		const { dir, host, publication } = await publish();
		try {
			expect(
				await requestAutomation({ op: "queue_prompt", sessionId: "session-a", prompt: " next " }, { dir }),
			).toEqual({ ok: true, value: { admission: "queued", afterSequence: 0 } });
			expect(
				await requestAutomation({ op: "queue_prompt", sessionId: "session-b", prompt: "x" }, { dir }),
			).toMatchObject({ ok: false, error: "stale_session" });
			host.deny();
			expect(
				await requestAutomation({ op: "queue_prompt", sessionId: "session-a", prompt: "x" }, { dir }),
			).toMatchObject({ ok: false, error: "denied" });
			expect(host.queued).toEqual(["next"]);
		} finally {
			await publication.close();
		}
	});

	it("removes a queued prompt once and reports a missing one as not found", async () => {
		const { dir, host, publication } = await publish();
		try {
			await requestAutomation({ op: "queue_prompt", sessionId: "session-a", prompt: "next" }, { dir });
			const remove = { op: "queue_remove", sessionId: "session-a", prompt: "next", queue: "followUp" } as const;
			expect(await requestAutomation(remove, { dir })).toMatchObject({ ok: true });
			expect(await requestAutomation(remove, { dir })).toMatchObject({ ok: false, error: "not_found" });
			expect(host.queued).toEqual([]);
		} finally {
			await publication.close();
		}
	});

	it("routes goal_set with a trimmed objective and rejects an empty one", async () => {
		const { dir, host, publication } = await publish();
		try {
			expect(
				await requestAutomation({ op: "goal_set", sessionId: "session-a", objective: " ship it " }, { dir }),
			).toMatchObject({ ok: true });
			expect(
				await requestAutomation({ op: "goal_set", sessionId: "session-a", objective: " " }, { dir }),
			).toMatchObject({ ok: false, error: "invalid_argument" });
			expect(host.goals).toEqual(["ship it"]);
		} finally {
			await publication.close();
		}
	});

	it("passes a loop condition through and rejects a malformed one", async () => {
		const { dir, host, publication } = await publish();
		try {
			const base = { op: "loop_start", sessionId: "session-a", prompt: "fix", iterations: 2 } as const;
			expect(
				await requestAutomation({ ...base, condition: { command: "bun test", until: true } }, { dir }),
			).toMatchObject({ ok: true });
			expect(
				await requestAutomation({ ...base, condition: { command: "", until: true } } as unknown as typeof base, {
					dir,
				}),
			).toMatchObject({ ok: false, error: "invalid_argument" });
			expect(host.loops).toEqual([
				{
					prompt: "fix",
					limit: { kind: "iterations", iterations: 2 },
					condition: { command: "bun test", until: true },
				},
			]);
		} finally {
			await publication.close();
		}
	});

	it("refuses unbounded or doubly bounded loops without reaching the host", async () => {
		const { dir, host, publication } = await publish();
		try {
			for (const bound of [{}, { iterations: 2, durationMs: 1_000 }, { iterations: 0 }, { durationMs: 1.5 }]) {
				const result = await requestAutomation(
					{ op: "loop_start", sessionId: "session-a", prompt: "x", ...bound },
					{ dir },
				);
				expect(result).toMatchObject({ ok: false, error: "invalid_argument" });
			}
			expect(host.loops).toEqual([]);
		} finally {
			await publication.close();
		}
	});

	it("rejects a change naming a session the host no longer shows", async () => {
		const { dir, host, publication } = await publish();
		try {
			host.switchSession("session-b");
			const result = await requestAutomation(
				{ op: "schedule_add", sessionId: "session-a", prompt: "x", when: "1m" },
				{ dir },
			);
			expect(result).toMatchObject({ ok: false, error: "stale_session" });
			expect(host.scheduled).toEqual([]);
		} finally {
			await publication.close();
		}
	});

	it("schedules, cancels once, and reports a missing id as not found", async () => {
		const { dir, host, publication } = await publish();
		try {
			expect(
				await requestAutomation(
					{ op: "schedule_add", sessionId: "session-a", prompt: "later", when: "1m" },
					{ dir },
				),
			).toEqual({ ok: true, value: { id: 1, text: "later", dueAt: 60_000 } });
			expect(await requestAutomation({ op: "schedule_cancel", sessionId: "session-a", id: 1 }, { dir })).toEqual({
				ok: true,
				value: { cancelled: 1 },
			});
			expect(
				await requestAutomation({ op: "schedule_cancel", sessionId: "session-a", id: 1 }, { dir }),
			).toMatchObject({
				ok: false,
				error: "not_found",
			});
			expect(host.scheduled).toEqual([]);
		} finally {
			await publication.close();
		}
	});

	it("passes a host refusal through as a failed result", async () => {
		const { dir, host, publication } = await publish();
		try {
			host.deny();
			const result = await requestAutomation(
				{ op: "loop_start", sessionId: "session-a", prompt: "x", iterations: 1 },
				{ dir },
			);
			expect(result).toMatchObject({ ok: false, error: "denied" });
		} finally {
			await publication.close();
		}
	});

	it("refuses a request without the metadata token", async () => {
		const { dir, publication } = await publish();
		try {
			const connection = await IpcConnection.connect(publication.endpoint, { framing: "lines", timeoutMs: 2_000 });
			const line = Promise.withResolvers<string>();
			connection.start(line.resolve, () => line.reject(new Error("closed")));
			connection.send(JSON.stringify({ v: 1, token: "wrong", op: "status" }));
			expect(JSON.parse(await line.promise)).toMatchObject({ ok: false, error: "authentication_failed" });
			expect(fs.statSync(dir).mode & 0o077).toBe(0);
		} finally {
			await publication.close();
		}
	});

	it("withdraws its discovery entry on close", async () => {
		const { dir, publication } = await publish();
		expect(listAutomationHosts({ dir })).toHaveLength(1);
		await publication.close();
		expect(listAutomationHosts({ dir })).toEqual([]);
		await expect(requestAutomation({ op: "status" }, { dir })).rejects.toThrow("No interactive omp session");
	});

	it("prunes a dead host's metadata and socket files", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-automation-"));
		dirs.push(dir);
		const child = Bun.spawnSync(["true"]);
		const endpoint = path.join(dir, "dead.sock");
		for (const file of [endpoint, `${endpoint}.bind.lock`]) fs.writeFileSync(file, "");
		fs.writeFileSync(
			path.join(dir, "dead.json"),
			JSON.stringify({ version: 1, pid: child.pid, endpoint, createdAt: 1, token: "t" }),
		);
		expect(listAutomationHosts({ dir })).toEqual([]);
		expect(fs.readdirSync(dir)).toEqual([]);
	});
	it("refuses a reused requestId carrying a different request instead of replaying the first answer", async () => {
		const { dir, host, publication } = await publish();
		try {
			const first = await requestAutomation(
				{ op: "queue_prompt", sessionId: "session-a", prompt: "one", requestId: "k" },
				{ dir },
			);
			expect(first).toEqual({ ok: true, value: { admission: "queued", afterSequence: 0 } });
			const retry = await requestAutomation(
				{ op: "queue_prompt", sessionId: "session-a", prompt: "one", requestId: "k" },
				{ dir },
			);
			expect(retry).toEqual(first);
			const reused = await requestAutomation(
				{ op: "goal_set", sessionId: "session-a", objective: "ship", requestId: "k" },
				{ dir },
			);
			expect(reused).toMatchObject({ ok: false, error: "invalid_argument" });
			expect([host.queued, host.goals]).toEqual([["one"], []]);
		} finally {
			await publication.close();
		}
	});
	it("refuses an oversized request with a definite error instead of an unknown outcome", async () => {
		const { dir, host, publication } = await publish();
		try {
			const result = await requestAutomation(
				{ op: "queue_prompt", sessionId: "session-a", prompt: "x".repeat(70 * 1024) },
				{ dir },
			);
			expect(result).toMatchObject({ ok: false, error: "invalid_argument" });
			expect(host.queued).toEqual([]);
		} finally {
			await publication.close();
		}
	});
	it("releases a requestId whose request was refused without acting, so the retry acts", async () => {
		const host = fakeHost();
		const queuePrompt = host.controller.queuePrompt;
		let busy = true;
		host.controller.queuePrompt = async prompt =>
			busy ? { ok: false, error: "busy", message: "waiting" } : queuePrompt(prompt);
		const { dir, publication } = await publish(host);
		try {
			const request = { op: "queue_prompt", sessionId: "session-a", prompt: "one", requestId: "k" } as const;
			expect(await requestAutomation(request, { dir })).toMatchObject({ ok: false, error: "busy" });
			busy = false;
			const acted = await requestAutomation(request, { dir });
			expect(acted).toEqual({ ok: true, value: { admission: "queued", afterSequence: 0 } });
			expect(await requestAutomation(request, { dir })).toEqual(acted);
			expect(host.queued).toEqual(["one"]);
		} finally {
			await publication.close();
		}
	});
	it("replays a repeated requestId without opening a second confirmation, even while the first is pending", async () => {
		const host = fakeHost();
		const queuePrompt = host.controller.queuePrompt;
		const answer = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		let confirmations = 0;
		host.controller.queuePrompt = async prompt => {
			confirmations++;
			entered.resolve();
			await answer.promise;
			return queuePrompt(prompt);
		};
		const { dir, publication } = await publish(host);
		try {
			const request = { op: "queue_prompt", sessionId: "session-a", prompt: "one", requestId: "k" } as const;
			const first = requestAutomation(request, { dir });
			// The first request is inside its confirmation before the retry is sent.
			await entered.promise;
			const retry = requestAutomation(request, { dir });
			answer.resolve();
			const expected = { ok: true as const, value: { admission: "queued", afterSequence: 0 } };
			expect([await first, await retry, await requestAutomation(request, { dir })]).toEqual([
				expected,
				expected,
				expected,
			]);
			expect([confirmations, host.queued]).toEqual([1, ["one"]]);
		} finally {
			await publication.close();
		}
	});
});
