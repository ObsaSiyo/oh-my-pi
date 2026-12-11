import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { HookEvent } from "@oh-my-pi/pi-coding-agent/extensibility/hook-events";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("ExtensionRunner observers", () => {
	test("an observer flips hasHandlers for its types and receives emitted events", async () => {
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			process.cwd(),
			SessionManager.inMemory(process.cwd()),
			{} as never,
		);
		expect(runner.hasHandlers("todos_changed")).toBe(false);
		const seen: string[] = [];
		const stop = runner.addObserver(["todos_changed"], event => {
			seen.push(event.type);
			throw new Error("observer errors never reach the emitter");
		});
		expect(runner.hasHandlers("todos_changed")).toBe(true);
		expect(runner.hasHandlers("job_start")).toBe(false);
		await runner.emit({ type: "todos_changed", phases: [] } as never);
		await runner.emit({ type: "job_start", jobId: "j", jobType: "bash", label: "x" } as never);
		expect(seen).toEqual(["todos_changed"]);
		stop();
		expect(runner.hasHandlers("todos_changed")).toBe(false);

		const all: string[] = [];
		const stopAll = runner.addObserver("all", event => all.push(event.type));
		expect(runner.hasHandlers("anything")).toBe(true);
		await runner.emit({ type: "job_start", jobId: "j", jobType: "bash", label: "x" } as never);
		stopAll();
		expect(all).toEqual(["job_start"]);
	});
});

describe("RPC hook event forwarding", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hooks-rpc-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "hooks-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
	});

	afterEach(async () => {
		await client?.stop();
		await removeWithRetries(directory);
	});

	test("forwards selected hook events, rejects unknown names, and turns off", async () => {
		const events: HookEvent[] = [];
		client.onHookEvent(event => events.push(event));
		await expect(client.setHookEvents(["not_a_hook"])).rejects.toThrow(/Unknown hook event/);
		expect(await client.setHookEvents(["dialog_opened", "dialog_closed"])).toEqual([
			"dialog_opened",
			"dialog_closed",
		]);
		await client.promptAndWait("/confirm");
		expect(events).toEqual([
			{ type: "dialog_opened", dialogId: "dialog-1", kind: "confirm", title: "Deploy?", message: "Ship it" },
			{ type: "dialog_closed", dialogId: "dialog-1", kind: "confirm", title: "Deploy?", state: "timeout" },
		]);

		expect(await client.setHookEvents(null)).toBeNull();
		await client.promptAndWait("/confirm");
		expect(events).toHaveLength(2);
	}, 30_000);

	test("the RPC loop replay emits loop_iteration", async () => {
		const iterations: HookEvent[] = [];
		client.onHookEvent(event => iterations.push(event));
		await client.setHookEvents(["loop_iteration"]);
		const done = Promise.withResolvers<void>();
		client.onHookEvent(event => {
			if (event.type === "loop_iteration" && event.iteration === 2) done.resolve();
		});
		await client.loopStart("tick", { iterations: 3 });
		await done.promise;
		expect(iterations).toEqual([
			{ type: "loop_iteration", prompt: "tick", iteration: 1, remaining: 1 },
			{ type: "loop_iteration", prompt: "tick", iteration: 2, remaining: 0 },
		]);
	}, 30_000);
});
