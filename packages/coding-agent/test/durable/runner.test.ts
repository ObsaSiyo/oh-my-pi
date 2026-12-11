import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AutomationResult } from "../../src/automation/local-endpoint";
import type { ChildExit, ChildSpawn, ManagedChild, ManagedChildState } from "../../src/daemon/module";
import {
	handback,
	requestTakeover,
	startSupervisorServices,
	Supervisor,
	type SupervisorDeps,
} from "../../src/durable/runner";
import type { BotRecord, InboxItem } from "../../src/durable/types";
import { openWakeQueue, type WakeQueue } from "../../src/durable/wakes";

const FIXTURE = path.join(import.meta.dir, "fixtures", "fake-rpc-child.ts");

/** One fake child process; views re-attach to it the way the daemon adopts raw fds after a re-exec. */
class FakeProc {
	readonly proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
	readonly exited: Promise<ChildExit>;
	#sink: ((chunk: Uint8Array) => void) | undefined;
	#pending: Uint8Array[] = [];
	#results = new Map<number, PromiseWithResolvers<AutomationResult<unknown>>>();
	#key = 0;
	#ended = false;
	constructor(spec: ChildSpawn) {
		const proc = Bun.spawn([process.execPath, FIXTURE, ...spec.args], {
			cwd: spec.cwd,
			env: spec.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		this.proc = proc;
		this.exited = proc.exited.then(code => ({ exitCode: code }));
		void (async () => {
			const decoder = new TextDecoder();
			let buffer = "";
			for await (const chunk of proc.stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
					const frame = JSON.parse(buffer.slice(0, nl));
					buffer = buffer.slice(nl + 1);
					if (frame.type === "test_automation_result") this.#results.get(frame.key)?.resolve(frame.result);
				}
				if (this.#sink) this.#sink(chunk);
				else this.#pending.push(chunk);
			}
			// A dead host answers nothing: its pending and later requests fail like a closed socket.
			this.#ended = true;
			for (const pending of this.#results.values()) pending.reject(new Error("endpoint closed without answering"));
		})();
	}
	/** The fixture's fake automation endpoint. */
	automation(req: Record<string, unknown>): Promise<AutomationResult<unknown>> {
		const key = ++this.#key;
		const pending = Promise.withResolvers<AutomationResult<unknown>>();
		if (this.#ended) pending.reject(new Error(`No automation endpoint for pid ${this.proc.pid}`));
		this.#results.set(key, pending);
		if (!this.#ended) {
			this.proc.stdin.write(`${JSON.stringify({ type: "test_automation", key, req })}\n`);
			this.proc.stdin.flush();
		}
		return pending.promise;
	}
	attach(sink: ((chunk: Uint8Array) => void) | undefined): void {
		this.#sink = sink;
		if (!sink) return;
		const pending = this.#pending;
		this.#pending = [];
		for (const chunk of pending) sink(chunk);
	}
	view(): ManagedChild {
		const self = this;
		let closed = false;
		return {
			pid: this.proc.pid,
			exited: this.exited,
			write(data) {
				if (closed) return false;
				self.proc.stdin.write(data);
				self.proc.stdin.flush();
				return true;
			},
			drained: async () => {},
			closeInput() {
				if (closed) return;
				closed = true;
				self.proc.stdin.end();
			},
			onStdout: sink => self.attach(sink),
			onStderr: () => {},
			kill: signal => self.proc.kill(signal),
			pauseOutput: async () => self.attach(undefined),
			resumeOutput: () => {},
			state: (): ManagedChildState => ({ pid: self.proc.pid, startedAt: 0, stdin: -1, stdout: -1, stderr: -1 }),
		};
	}
}

interface Harness {
	deps: SupervisorDeps;
	bots: Map<string, BotRecord>;
	events: Array<{ botId: string; type: string; data: Record<string, unknown> }>;
	procs: Map<number, FakeProc>;
	spawned: ChildSpawn[];
	queue: WakeQueue;
	timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
	decide(approve: boolean): void;
	opened: Promise<void>;
	logFile: string;
}

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-runner-"));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function bot(id: string, patch: Partial<BotRecord> = {}): BotRecord {
	return {
		id,
		name: id,
		role: "r",
		cwd: root,
		state: "idle",
		createdAt: 0,
		updatedAt: 0,
		revision: 1,
		session: "reuse",
		...patch,
	};
}

function harness(
	mode: string,
	opts: { concurrency?: number; procs?: Map<number, FakeProc>; queue?: WakeQueue; env?: Record<string, string> } = {},
): Harness {
	const bots = new Map<string, BotRecord>();
	const events: Harness["events"] = [];
	const procs = opts.procs ?? new Map<number, FakeProc>();
	const spawned: ChildSpawn[] = [];
	const timers: Harness["timers"] = [];
	const logFile = path.join(root, "rpc.log");
	const queue = opts.queue ?? openWakeQueue({ root: path.join(root, "bots"), now: () => 1_000 });
	const decision = Promise.withResolvers<boolean>();
	const opened = Promise.withResolvers<void>();
	const deps: SupervisorDeps = {
		now: () => 1_000,
		sleep: async () => {},
		setTimer(fn, ms) {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer(handle) {
			const timer = timers.find(t => t === handle);
			if (timer) timer.cleared = true;
		},
		spawn(spec) {
			spawned.push(spec);
			const proc = new FakeProc(spec);
			procs.set(proc.proc.pid, proc);
			return proc.view();
		},
		adoptChild: state => procs.get(state.pid)?.view(),
		command: { application: process.execPath, args: [] },
		env: { ...(process.env as Record<string, string>), FAKE_RPC_MODE: mode, FAKE_RPC_LOG: logFile, ...opts.env },
		bots: {
			get: id => bots.get(id),
			update(id, patch, expectedRevision) {
				const current = bots.get(id);
				if (!current || current.revision !== expectedRevision) throw new Error("RevisionConflict");
				const next = { ...current, ...patch, revision: current.revision + 1 };
				bots.set(id, next);
				return next;
			},
		},
		journal(botId, type, data) {
			events.push({ botId, type, data });
		},
		automation(pid, request) {
			const proc = procs.get(pid);
			if (!proc) return Promise.reject(new Error(`No automation endpoint for pid ${pid}`));
			return proc.automation(request);
		},
		wakes: queue,
		inbox: {
			openInboxItem(botId, input): InboxItem {
				opened.resolve();
				return {
					id: "inbox-1",
					botId,
					kind: input.kind,
					title: input.title,
					effect: input.effect,
					createdAt: 0,
					expiresAt: input.ttlMs,
					status: "pending",
				};
			},
			async awaitDecision() {
				return { approved: await decision.promise };
			},
		},
		concurrency: opts.concurrency ?? 4,
		idleMs: 60_000,
		pollMs: 30_000,
	};
	return {
		deps,
		bots,
		events,
		procs,
		spawned,
		queue,
		timers,
		logFile,
		decide: approve => decision.resolve(approve),
		opened: opened.promise,
	};
}

function received(h: Harness): Array<Record<string, unknown>> {
	return fs
		.readFileSync(h.logFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
}

function wake(h: Harness, botId: string, requestId: string, dueAt = 500) {
	return h.queue.enqueueWake(botId, { dueAt, source: { kind: "manual" }, prompt: `do ${requestId}`, requestId });
}

const killAll = (h: Harness) => {
	for (const proc of h.procs.values()) proc.proc.kill();
};

describe("Supervisor", () => {
	it("delivers a due wake through the child's automation endpoint with its requestId, then settles the bot", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { sessionFile: "/sessions/old.jsonl", session: "reuse" }));
		const w = wake(h, "b1", "req-1");
		const sup = new Supervisor(h.deps);
		const runs = await sup.tick();
		expect(runs).toHaveLength(1);
		expect(await runs[0].done).toEqual({ status: "completed" });

		const spec = h.spawned[0];
		expect(spec.cwd).toBe(root);
		expect(spec.args.slice(0, 4)).toEqual(["--mode", "rpc", "--session", "/sessions/old.jsonl"]);
		expect(spec.env.OMP_BOT_ID).toBe("b1");
		const log = received(h);
		expect(log.findIndex(m => m.type === "set_automation" && m.enabled === true)).toBeGreaterThan(0);
		expect(log.find(m => m.type === "queued_prompt")).toEqual({
			type: "queued_prompt",
			requestId: "req-1",
			prompt: "do req-1",
		});
		expect(log.some(m => m.type === "prompt")).toBe(false);
		expect(h.queue.get(w.id)?.status).toBe("delivered");
		expect(h.bots.get("b1")).toMatchObject({ state: "idle", sessionFile: "/sessions/s1.jsonl" });
		expect(h.events.map(e => e.type)).toEqual(["run_start", "run_baseline", "run_end", "session_file"]);
		// Idle child is closed after idleMs on the injected timer.
		const idle = h.timers.find(t => t.ms === 60_000 && !t.cleared);
		expect(idle).toBeDefined();
		idle!.fn();
		expect(await h.procs.get(spec ? [...h.procs.keys()][0] : 0)!.exited).toEqual({ exitCode: 0 });
		await sup.stop("test");
	});

	it("marks a run interrupted and its wake failed when the child dies mid-run, without retrying", async () => {
		const h = harness("crash");
		h.bots.set("b1", bot("b1"));
		const w = wake(h, "b1", "req-crash");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("interrupted");
		expect(h.queue.get(w.id)?.status).toBe("failed");
		expect(h.bots.get("b1")?.state).toBe("failed");
		expect(h.events.map(e => e.type)).toEqual(["run_start", "run_baseline", "interrupted"]);
		expect(await sup.tick()).toHaveLength(0);
		expect(h.spawned).toHaveLength(1);
		await sup.stop("test");
	});

	it("records the run's tokens and cost from the session stats on run_end", async () => {
		const step = { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, cost: 0.25 };
		const h = harness("ok", {
			env: { FAKE_RPC_STATS: JSON.stringify({ base: { ...step, cost: 1 }, step }) },
		});
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-u1");
		const sup = new Supervisor(h.deps);
		const [first] = await sup.tick();
		expect((await first.done).status).toBe("completed");
		wake(h, "b1", "req-u2");
		const [second] = await sup.tick();
		expect((await second.done).status).toBe("completed");
		const ends = h.events.filter(e => e.type === "run_end");
		// The resumed session's prior spend (base) is not charged to either run.
		const run = { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, total: 1550, cost: 0.25 };
		expect(ends.map(e => e.data.usage)).toEqual([run, run]);
		expect(ends[1].data.sessionUsage).toMatchObject({ input: 3000, cost: 1.5 });
		expect(ends[0].data.summary).toBe("done do req-u1");
		killAll(h);
		await sup.stop("test");
	});

	it("on an older host, charges the run the subagents it started, from the subagents op", async () => {
		// costbot: own $0.797 per run; Card01 ($0.99) existed before this run, Card02 ($8.91) started in it.
		const step = { input: 700_000, output: 45_000, cacheRead: 0, cacheWrite: 0, cost: 0.797 };
		const subagents = [
			{ id: "Card01", status: "completed", tokens: 310_000, cost: 0.99 },
			{ id: "Card02", status: "running", tokens: 2_900_000, cost: 8.91, fromRun: 1 },
		];
		const h = harness("ok", {
			env: { FAKE_RPC_STATS: JSON.stringify({ step }), FAKE_RPC_SUBAGENTS: JSON.stringify(subagents) },
		});
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-old");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		expect(h.events.find(e => e.type === "run_baseline")?.data).toMatchObject({
			sessionUsage: { cost: 0.99, total: 310_000 },
			inclSubagents: true,
		});
		const end = h.events.find(e => e.type === "run_end")!.data;
		expect(end.inclSubagents).toBe(true);
		expect((end.usage as { cost: number }).cost).toBeCloseTo(0.797 + 8.91, 6);
		expect((end.usage as { total: number }).total).toBe(745_000 + 2_900_000);
		killAll(h);
		await sup.stop("test");
	});

	it("charges the subagent tree's spend beyond task results to the run", async () => {
		const step = { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1, treeCost: 0.9, treeTokens: 5000 };
		const h = harness("ok", { env: { FAKE_RPC_STATS: JSON.stringify({ step }) } });
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-t1");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		expect(h.events.find(e => e.type === "run_end")?.data.usage).toEqual({
			input: 100,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 5100,
			cost: 1,
		});
		killAll(h);
		await sup.stop("test");
	});

	describe("runs finish their work (D26)", () => {
		const phases = (...tasks: Array<Record<string, string>>) => JSON.stringify([{ name: "p", tasks }]);
		const open = { content: "write tests", status: "in_progress" };
		const done = { content: "ship", status: "completed" };

		/** A gated run; each `release` ends one agent turn and resolves with the supervisor's decision. */
		async function gated(todos: string, patch: Partial<BotRecord> = {}) {
			const h = harness("gated", { env: { FAKE_TODOS: todos } });
			h.bots.set("b1", bot("b1", patch));
			wake(h, "b1", "req-d26");
			let next = Promise.withResolvers<string>();
			h.deps.onContinuation = (_botId, decision) => {
				next.resolve(decision);
				next = Promise.withResolvers();
			};
			const sup = new Supervisor(h.deps);
			const [run] = await sup.tick();
			const proc = [...h.procs.values()][0]!;
			const release = () => {
				const decided = next.promise;
				proc.proc.stdin.write(`${JSON.stringify({ type: "test_release" })}\n`);
				proc.proc.stdin.flush();
				return decided;
			};
			const steered = () => received(h).filter(m => m.type === "steered");
			const stop = async () => {
				killAll(h);
				await sup.stop("test");
			};
			return { h, run: run!, release, steered, stop };
		}

		it("steers the same session once with the open items, then ends when they are done", async () => {
			const g = await gated(phases(open, done));
			expect(await g.release()).toBe("continue");
			expect(g.steered()).toEqual([
				{
					type: "steered",
					requestId: "req-d26:continue-1",
					prompt:
						"Your todo list still has open items: write tests. Continue until all are done, or mark one blocked with the exact reason.",
				},
			]);
			expect(g.h.events.some(e => e.type === "run_end")).toBe(false);
			await g.stop();
		});

		it("honours the continuation limit, then ends the run incomplete with the open items", async () => {
			const g = await gated(phases(open), { maxContinue: 2 });
			expect(await g.release()).toBe("continue");
			expect(await g.release()).toBe("continue");
			const ended = g.release();
			expect(await g.run.done).toMatchObject({ status: "incomplete" });
			expect(await ended).toBe("end");
			expect(g.steered()).toHaveLength(2);
			expect(g.h.events.find(e => e.type === "run_end")?.data).toMatchObject({
				status: "incomplete",
				open: ["write tests"],
			});
			expect(g.h.queue.list("b1")[0]?.status).toBe("delivered");
			await g.stop();
		});

		it("does not continue when everything is done or blocked with a reason", async () => {
			const g = await gated(
				phases(done, { content: "deploy", status: "blocked", reason: "no credentials" }, { content: "x", status: "abandoned" }),
			);
			const ended = g.release();
			expect(await g.run.done).toMatchObject({ status: "completed" });
			expect(await ended).toBe("end");
			expect(g.steered()).toEqual([]);
			await g.stop();
		});

		it("does not continue a run paused by the budget gate or a takeover", async () => {
			const g = await gated(phases(open));
			g.h.bots.set("b1", { ...g.h.bots.get("b1")!, state: "paused", pausedReason: "budget: exhausted" });
			const ended = g.release();
			expect(await g.run.done).toMatchObject({ status: "completed" });
			expect(await ended).toBe("end");
			expect(g.steered()).toEqual([]);
			await g.stop();
		});
	});

	describe("todo freshness", () => {
		const commit = (id: string) => [
			{
				type: "tool_start",
				data: { name: "bash", args: { text: `{"command":"git commit -m card-${id}"}` } },
				ids: { toolCallId: id },
			},
			{ type: "tool_end", data: { name: "bash", status: "completed" }, ids: { toolCallId: id } },
		];
		const todos = { type: "todos", data: { counts: { open: 1, done: 1 } } };

		/** A gated run with a journal to push; each push resolves with the batch's steer decision. */
		async function watched() {
			const h = harness("gated");
			h.bots.set("b1", bot("b1"));
			wake(h, "b1", "req-todo");
			let batch = Promise.withResolvers<string | undefined>();
			h.deps.onTodoBatch = (_botId, steered) => {
				batch.resolve(steered);
				batch = Promise.withResolvers();
			};
			const sup = new Supervisor(h.deps);
			const [run] = await sup.tick();
			const proc = [...h.procs.values()][0]!;
			const push = (events: unknown[]) => {
				const decided = batch.promise;
				proc.proc.stdin.write(`${JSON.stringify({ type: "test_events", events })}\n`);
				proc.proc.stdin.flush();
				return decided;
			};
			const steers = () => h.events.filter(e => e.type === "todo_steer");
			const finish = async () => {
				proc.proc.stdin.write(`${JSON.stringify({ type: "test_release" })}\n`);
				proc.proc.stdin.flush();
				await run.done;
				killAll(h);
				await sup.stop("test");
			};
			return { h, push, steers, finish };
		}

		it("steers exactly once when a commit lands with stale todos", async () => {
			const { h, push, steers, finish } = await watched();
			expect(await push([todos, ...commit("c1")])).toBe("commit");
			expect(
				await push([{ type: "tool_start", data: { name: "read" }, ids: { toolCallId: "r1" } }]),
			).toBeUndefined();
			expect(steers()).toHaveLength(1);
			expect(steers()[0]!.data).toMatchObject({ signal: "commit", ok: true });
			const steered = received(h).filter(m => m.type === "steered");
			expect(steered).toEqual([
				{
					type: "steered",
					requestId: "req-todo:todo-steer-1",
					prompt:
						"Update your todo panel now: mark finished items done and the next one in progress, before continuing.",
				},
			]);
			await finish();
		});

		it("does not steer when a todos update follows the commit in the same step", async () => {
			const { h, push, steers, finish } = await watched();
			expect(await push([...commit("c1"), todos])).toBeUndefined();
			// Updated since the previous signal: the next commit is fresh too.
			expect(await push(commit("c2"))).toBeUndefined();
			expect(steers()).toHaveLength(0);
			expect(received(h).some(m => m.type === "steered")).toBe(false);
			await finish();
		});

		it("steers when a subagent ends with stale todos", async () => {
			const { push, steers, finish } = await watched();
			expect(await push([{ type: "subagent_end", data: { id: "Scan", status: "completed" } }])).toBe("subagent_end");
			expect(steers()[0]!.data).toMatchObject({ signal: "subagent_end" });
			await finish();
		});
	});

	it("waits for a cold child's endpoint instead of journaling a retry", async () => {
		const h = harness("ok", { env: { FAKE_STATUS_FAILS: "3" } });
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-cold");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect(await run.done).toEqual({ status: "completed" });
		expect(h.events.filter(e => e.type === "run_end").map(e => e.data.status)).toEqual(["completed"]);
		killAll(h);
		await sup.stop("test");
	});

	it("still retries when the endpoint never appears within the wait", async () => {
		const h = harness("ok", { env: { FAKE_STATUS_FAILS: "1000" } });
		h.deps.endpointWaitMs = 1_000;
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-never");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("retry");
		killAll(h);
		await sup.stop("test");
	});

	it("starts a new session per manual wake, carrying only a bounded previous-run summary", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { sessionFile: "/sessions/old.jsonl", session: "fresh" }));
		const sup = new Supervisor(h.deps);
		wake(h, "b1", "req-1");
		expect((await (await sup.tick())[0].done).status).toBe("completed");
		h.bots.set("b1", { ...h.bots.get("b1")!, lastSummary: "x".repeat(5000) });
		wake(h, "b1", "req-2");
		expect((await (await sup.tick())[0].done).status).toBe("completed");
		expect(h.spawned).toHaveLength(2);
		for (const spec of h.spawned) expect(spec.args).not.toContain("--session");
		const argv = h.spawned[1].args;
		const directive = argv[argv.indexOf("--append-system-prompt") + 1];
		expect(directive).toContain("Previous run (summary)");
		expect(directive.length).toBeLessThan(6000);
		expect(h.events.map(e => e.type)).toContain("session_file");
		killAll(h);
		await sup.stop("test");
	});

	it("passes the frugal --config overlay unless the bot names a model", async () => {
		const h = harness("ok");
		h.deps.frugalConfig = async () => "/tmp/frugal.yml";
		h.bots.set("b1", bot("b1"));
		h.bots.set("b2", bot("b2", { model: "p/explicit" }));
		const sup = new Supervisor(h.deps);
		wake(h, "b1", "r1");
		wake(h, "b2", "r2");
		await Promise.all((await sup.tick()).map(r => r.done));
		const arg = (id: string) => h.spawned.find(s => s.env.OMP_BOT_ID === id)!.args;
		expect(arg("b1")).toContain("--config");
		expect(arg("b1")[arg("b1").indexOf("--config") + 1]).toBe("/tmp/frugal.yml");
		expect(arg("b2")).not.toContain("--config");
		expect(arg("b2")).toContain("p/explicit");
		killAll(h);
		await sup.stop("test");
	});

	it("injects the unattended directive with the budget-decision sentence and memory", async () => {
		const h = harness("ok");
		h.deps.memory = async () => "## Memory\n- [note] prefers small PRs";
		h.bots.set("b1", bot("b1", { name: "triage", workflowId: "wf-1" }));
		wake(h, "b1", "req-d");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		const argv = h.spawned[0].args;
		const directive = argv[argv.indexOf("--append-system-prompt") + 1];
		expect(directive).toContain("unattended as bot triage");
		expect(directive).toContain("That envelope IS the budget decision that user rules such as AGENTS.md require");
		expect(directive).toContain("wf-1");
		expect(directive).toContain("prefers small PRs");
		// B8: frugal by default; the balance is never a target. B9: the child's session links to the envelope.
		expect(directive).toContain("never a target, so do not use up the remaining balance");
		expect(h.spawned[0].env.OMP_BOT_WORKFLOW_ID).toBe("wf-1");
		killAll(h);
		await sup.stop("test");
	});

	it("auto-approves the child's confirm under full autonomy and journals auto-review", async () => {
		const h = harness("confirm");
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-auto");
		let opened = false;
		h.deps.inbox.openInboxItem = () => {
			opened = true;
			throw new Error("inbox must not be asked");
		};
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		expect(opened).toBe(false);
		expect(received(h).find(m => m.type === "extension_ui_response")).toEqual({
			type: "extension_ui_response",
			id: "ui-1",
			confirmed: true,
		});
		expect(h.events.find(e => e.type === "approval_end")?.data).toMatchObject({
			kind: "confirm",
			status: "approved",
			decidedBy: "auto-review",
		});
		killAll(h);
		await sup.stop("test");
	});

	it("answers a supervised bot's confirm from the inbox decision", async () => {
		const h = harness("confirm");
		h.bots.set("b1", bot("b1", { autonomy: "supervised" }));
		wake(h, "b1", "req-c");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		await h.opened;
		expect(h.bots.get("b1")?.state).toBe("waiting_approval");
		h.decide(true);
		expect((await run.done).status).toBe("completed");
		expect(received(h).find(m => m.type === "extension_ui_response")).toEqual({
			type: "extension_ui_response",
			id: "ui-1",
			confirmed: true,
		});
		killAll(h);
		await sup.stop("test");
	});

	it("approves the endpoint's confirmation of its own queue_prompt without an inbox item", async () => {
		const h = harness("endpoint-confirm");
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-self");
		let opened = false;
		h.deps.inbox.openInboxItem = () => {
			opened = true;
			throw new Error("inbox must not be asked");
		};
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		expect(opened).toBe(false);
		expect(received(h).find(m => m.type === "extension_ui_response")).toEqual({
			type: "extension_ui_response",
			id: "ui-auto",
			confirmed: true,
		});
		killAll(h);
		await sup.stop("test");
	});

	it("puts a wake the endpoint refused as busy back with backoff, without running it", async () => {
		const h = harness("ok", { env: { FAKE_ENDPOINT_ERROR: "busy" } });
		h.bots.set("b1", bot("b1"));
		const w = wake(h, "b1", "req-busy");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect(await run.done).toEqual({ status: "retry", error: "busy: fake busy" });
		expect(h.queue.get(w.id)).toMatchObject({ status: "pending", dueAt: 3_000, attempts: 1 });
		expect(received(h).some(m => m.type === "queued_prompt")).toBe(false);
		expect(h.events.map(e => e.type)).toEqual(["run_start", "run_baseline", "run_end"]);
		expect(h.events[2].data).toMatchObject({ status: "retry", retryAt: 3_000 });
		expect(h.bots.get("b1")?.state).toBe("idle");
		killAll(h);
		await sup.stop("test");
	});

	it("fails a wake for good when the endpoint denies it", async () => {
		const h = harness("ok", { env: { FAKE_ENDPOINT_ERROR: "denied" } });
		h.bots.set("b1", bot("b1"));
		const w = wake(h, "b1", "req-denied");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		expect(await run.done).toEqual({ status: "failed", error: "denied: fake denied" });
		expect(h.queue.get(w.id)?.status).toBe("failed");
		expect(h.events.find(e => e.type === "run_end")).toMatchObject({
			type: "run_end",
			data: { status: "failed", error: "denied: fake denied" },
		});
		expect(await sup.tick()).toHaveLength(0);
		killAll(h);
		await sup.stop("test");
	});

	it("records the running child's endpoint for --bot and clears it when the child exits", async () => {
		const h = harness("ok");
		const hosts = new Map<string, { pid: number; sessionId: string }>();
		h.deps.hosts = { set: (id, host) => void hosts.set(id, host), clear: id => void hosts.delete(id) };
		h.bots.set("b1", bot("b1"));
		wake(h, "b1", "req-host");
		const sup = new Supervisor(h.deps);
		const [run] = await sup.tick();
		await run.done;
		const pid = [...h.procs.keys()][0];
		expect(hosts.get("b1")).toEqual({ pid, sessionId: "s1" });
		await sup.stop("test");
		await h.procs.get(pid)!.exited;
		expect(hosts.has("b1")).toBe(false);
	});

	it("runs one wake per bot at a time and honours the global concurrency limit", async () => {
		const h = harness("gated", { concurrency: 2 });
		for (const id of ["b1", "b2", "b3"]) h.bots.set(id, bot(id));
		wake(h, "b1", "r1a", 100);
		wake(h, "b1", "r1b", 200);
		wake(h, "b2", "r2", 300);
		wake(h, "b3", "r3", 400);
		const sup = new Supervisor(h.deps);
		const runs = await sup.tick();
		expect(runs.map(r => r.botId)).toEqual(["b1", "b2"]);
		expect(await sup.tick()).toHaveLength(0);
		// Releasing b1 frees a slot; the next tick takes b1's second wake (oldest first) before b3's.
		const b1 = [...h.procs.values()][0];
		b1.proc.stdin.write(`${JSON.stringify({ type: "test_release" })}\n`);
		b1.proc.stdin.flush();
		await runs[0].done;
		const next = await sup.tick();
		expect(next.map(r => r.botId)).toEqual(["b1"]);
		expect(h.spawned).toHaveLength(2);
		killAll(h);
		await sup.stop("test");
	});

	it("adopts a live child after a re-exec and finishes its run", async () => {
		const procs = new Map<number, FakeProc>();
		const a = harness("gated", { procs });
		a.bots.set("b1", bot("b1"));
		const w = wake(a, "b1", "req-adopt");
		const first = new Supervisor(a.deps);
		await first.tick();
		const snapshot = first.detach();

		const b = harness("gated", { procs, queue: a.queue });
		b.bots.set("b1", a.bots.get("b1")!);
		const second = new Supervisor(b.deps, snapshot);
		const [adopted] = await second.start();
		expect(adopted.wakeId).toBe(w.id);
		const proc = [...procs.values()][0];
		proc.proc.stdin.write(`${JSON.stringify({ type: "test_release" })}\n`);
		proc.proc.stdin.flush();
		expect((await adopted.done).status).toBe("completed");
		expect(a.queue.get(w.id)?.status).toBe("delivered");
		expect(b.spawned).toHaveLength(0);
		killAll(b);
		await second.stop("test");
	});

	it("records a run whose child is gone after a restart as interrupted", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { state: "running" }));
		const w = wake(h, "b1", "req-lost");
		h.queue.markDelivering(w.id);
		const sup = new Supervisor(h.deps, {
			sessions: [
				{
					botId: "b1",
					child: { pid: 999_999_999, startedAt: 0, stdin: 0, stdout: 0, stderr: 0 },
					run: { wakeId: w.id, requestId: "req-lost" },
				},
			],
		});
		expect(await sup.start()).toHaveLength(0);
		expect(h.queue.get(w.id)?.status).toBe("failed");
		expect(h.events.map(e => e.type)).toEqual(["interrupted"]);
		expect(await sup.tick()).toHaveLength(0);
		await sup.stop("test");
	});

	it("settles a wake left delivering by a killed serve process as interrupted, never redelivered", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { state: "running" }));
		const w = wake(h, "b1", "req-orphan");
		h.queue.markDelivering(w.id);
		// serve mode restart: a fresh queue over the same files, no daemon snapshot, nothing to adopt
		const queue = openWakeQueue({ root: path.join(root, "bots"), now: () => 1_000 });
		const restarted = harness("ok", { queue });
		restarted.bots.set("b1", h.bots.get("b1")!);
		const sup = new Supervisor(restarted.deps);
		expect(await sup.start()).toHaveLength(0);
		expect(queue.get(w.id)?.status).toBe("failed");
		expect(restarted.events).toEqual([
			{ botId: "b1", type: "interrupted", data: expect.objectContaining({ wakeId: w.id, uncertain: true }) },
		]);
		expect(restarted.bots.get("b1")?.state).toBe("failed");
		expect(await sup.tick()).toHaveLength(0);
		expect(restarted.spawned).toHaveLength(0);
		await sup.stop("test");
	});

	it("schedules the next tick at nextDueAt on the injected clock, capped by pollMs", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1"));
		h.queue.enqueueWake("b1", { dueAt: 6_000, source: { kind: "manual" }, prompt: "later" });
		const sup = new Supervisor(h.deps);
		await sup.start();
		expect(h.timers.filter(t => !t.cleared).map(t => t.ms)).toEqual([5_000]);
		await sup.stop("test");
	});
});

describe("takeover", () => {
	it("blocks unattended delivery until handback", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { sessionFile: "/sessions/s0.jsonl" }));
		const store = {
			get: (id: string) => h.bots.get(id),
			update: h.deps.bots.update,
			journal: h.deps.journal,
		};
		const taken = await requestTakeover("b1", store);
		expect(taken).toEqual({ sessionFile: "/sessions/s0.jsonl", cwd: root });
		expect(h.bots.get("b1")?.state).toBe("paused");
		wake(h, "b1", "req-t");
		const sup = new Supervisor(h.deps);
		expect(await sup.tick()).toHaveLength(0);
		await handback("b1", store);
		expect(h.bots.get("b1")?.state).toBe("idle");
		const [run] = await sup.tick();
		expect((await run.done).status).toBe("completed");
		expect(h.events.map(e => e.type).slice(0, 2)).toEqual(["takeover", "handback"]);
		killAll(h);
		await sup.stop("test");
	});
});

describe("budget gate", () => {
	it("stops a fully autonomous bot: paused with the reason, budget_stop, no inbox item", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { workflowId: "wf" }));
		const w = wake(h, "b1", "req-full");
		const paused: string[] = [];
		h.deps.budget = {
			refusal: async () => "workflow-envelope: exhausted",
			pause: async botId => {
				paused.push(botId);
			},
		};
		h.deps.inbox.openInboxItem = () => {
			throw new Error("inbox must not be asked");
		};
		const sup = new Supervisor(h.deps);
		expect(await sup.tick()).toHaveLength(0);
		expect(paused).toEqual([]);
		expect(h.bots.get("b1")).toMatchObject({ state: "paused", pausedReason: "budget: workflow-envelope: exhausted" });
		expect(h.events.find(e => e.type === "budget_stop")?.data).toEqual({
			workflowId: "wf",
			reason: "workflow-envelope: exhausted",
		});
		expect(h.queue.get(w.id)?.status).toBe("pending");
		expect(h.spawned).toHaveLength(0);
		await sup.stop("test");
	});

	it("pauses a supervised bot through the budget inbox when admission refuses", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { workflowId: "wf", autonomy: "supervised" }));
		const w = wake(h, "b1", "req-b");
		const paused: string[] = [];
		h.deps.budget = {
			refusal: async () => "workflow-envelope: exhausted",
			pause: async (botId, reason) => {
				paused.push(`${botId}:${reason}`);
			},
		};
		const sup = new Supervisor(h.deps);
		expect(await sup.tick()).toHaveLength(0);
		expect(paused).toEqual(["b1:workflow-envelope: exhausted"]);
		expect(h.queue.get(w.id)?.status).toBe("pending");
		expect(h.spawned).toHaveLength(0);
		await sup.stop("test");
	});
});

describe("supervisor services", () => {
	const hooks = (enabled: boolean, log: string[]) => ({
		adapterEnabled: async () => enabled,
		startAdapter: async () => {
			log.push("adapter:start");
			return { stop: () => log.push("adapter:stop") };
		},
		startTriggers: () => {
			log.push("triggers:start");
			return () => log.push("triggers:stop");
		},
	});

	it("starts the HTTP adapter when enabled and stops it with the supervisor", async () => {
		const log: string[] = [];
		const stop = await startSupervisorServices(hooks(true, log));
		expect(log).toEqual(["triggers:start", "adapter:start"]);
		await stop();
		expect(log).toEqual(["triggers:start", "adapter:start", "triggers:stop", "adapter:stop"]);
	});

	it("does not start the HTTP adapter when disabled", async () => {
		const log: string[] = [];
		const stop = await startSupervisorServices(hooks(false, log));
		await stop();
		expect(log).toEqual(["triggers:start", "triggers:stop"]);
	});

	it("runs services and the pre-tick hook from the supervisor", async () => {
		const h = harness("ok");
		const log: string[] = [];
		h.deps.startServices = () => startSupervisorServices(hooks(true, log));
		h.deps.beforeTick = now => {
			log.push(`tick:${now}`);
		};
		const sup = new Supervisor(h.deps);
		await sup.start();
		await sup.tick();
		await sup.stop("test");
		expect(log).toEqual(["triggers:start", "adapter:start", "tick:1000", "triggers:stop", "adapter:stop"]);
	});
});
