import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
			for await (const chunk of proc.stdout) {
				if (this.#sink) this.#sink(chunk);
				else this.#pending.push(chunk);
			}
		})();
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
		...patch,
	};
}

function harness(
	mode: string,
	opts: { concurrency?: number; procs?: Map<number, FakeProc>; queue?: WakeQueue } = {},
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
		env: { ...(process.env as Record<string, string>), FAKE_RPC_MODE: mode, FAKE_RPC_LOG: logFile },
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
	it("delivers a due wake as an RPC prompt carrying its requestId, then settles the bot", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { sessionFile: "/sessions/old.jsonl" }));
		const w = wake(h, "b1", "req-1");
		const sup = new Supervisor(h.deps);
		const runs = await sup.tick();
		expect(runs).toHaveLength(1);
		expect(await runs[0].done).toEqual({ status: "completed" });

		const spec = h.spawned[0];
		expect(spec.cwd).toBe(root);
		expect(spec.args).toEqual(["--mode", "rpc", "--session", "/sessions/old.jsonl"]);
		expect(spec.env.OMP_BOT_ID).toBe("b1");
		const prompt = received(h).find(m => m.type === "prompt");
		expect(prompt).toMatchObject({ id: "req-1", message: "do req-1" });
		expect(h.queue.get(w.id)?.status).toBe("delivered");
		expect(h.bots.get("b1")).toMatchObject({ state: "idle", sessionFile: "/sessions/s1.jsonl" });
		expect(h.events.map(e => e.type)).toEqual(["run_start", "run_end"]);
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
		expect(h.events.map(e => e.type)).toEqual(["run_start", "interrupted"]);
		expect(await sup.tick()).toHaveLength(0);
		expect(h.spawned).toHaveLength(1);
		await sup.stop("test");
	});

	it("answers the child's confirm from the inbox decision", async () => {
		const h = harness("confirm");
		h.bots.set("b1", bot("b1"));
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
	it("pauses the bot instead of running when admission refuses", async () => {
		const h = harness("ok");
		h.bots.set("b1", bot("b1", { workflowId: "wf" }));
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
