import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type Notice = Extract<AgentSessionEvent, { type: "notice" }>;

/** Resolves once `predicate` holds, polling briefly; fails the test on timeout. */
async function until(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
}

describe("RPC loop_start with a while/until condition", () => {
	let client: RpcClient;
	let directory: string;
	let turns: number;
	let notices: Notice[];

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-loop-condition-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "loop-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		turns = 0;
		notices = [];
		client.onSessionEvent(event => {
			if (event.type === "agent_end") turns++;
			if (event.type === "notice") notices.push(event);
		});
		await client.start();
	});

	afterEach(async () => {
		await client.stop();
		await removeWithRetries(directory);
	});

	test("--until stops replaying once the condition succeeds and reports it", async () => {
		// Fails on its first two evaluations, succeeds on the third: three turns run in total.
		const condition = 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > count; [ "$n" -ge 3 ]';
		await client.loopStart("work", { iterations: 10 }, { until: condition });

		await until(() => notices.length > 0, "the loop notice");
		expect(notices).toEqual([expect.objectContaining({ type: "notice", level: "info", source: "loop" })]);
		expect(turns).toBe(3);
		expect((await fs.readFile(path.join(directory, "count"), "utf8")).trim()).toBe("3");
		expect(await client.loopStatus()).toEqual({ active: false });
	}, 30_000);

	test("--while that fails halts before consuming another iteration", async () => {
		await client.loopStart("work", { iterations: 3 }, { while: "while [ ! -f go ]; do sleep 0.02; done; exit 1" });
		await until(() => turns === 1, "the first turn");
		// While the condition is pending, only the first iteration has been spent.
		expect(await client.loopStatus()).toMatchObject({ active: true, limit: { kind: "iterations", remaining: 2 } });

		await fs.writeFile(path.join(directory, "go"), "");
		await until(() => notices.length > 0, "the loop notice");
		expect(notices).toEqual([expect.objectContaining({ level: "info", source: "loop" })]);
		expect(turns).toBe(1);
		expect(await client.loopStatus()).toEqual({ active: false });
	}, 30_000);

	test("loop_stop kills a slow condition command in flight", async () => {
		await client.loopStart("work", { iterations: 3 }, { until: "touch started; sleep 1; touch survived" });
		await until(() => fs.exists(path.join(directory, "started")), "the condition to start");

		await client.loopStop();
		expect(await client.loopStatus()).toEqual({ active: false });
		await Bun.sleep(1_500);
		expect(await fs.exists(path.join(directory, "survived"))).toBe(false);
		expect(turns).toBe(1);
		expect(notices).toEqual([]);
	}, 30_000);
});

describe("RPC loop replay budget admission", () => {
	test("a refused replay stops the loop without counting an iteration or completing", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-loop-admission-"));
		const client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "loop-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", LOOP_RPC_MAX_TIME_PASSED: "1" },
		});
		let turns = 0;
		const notices: Notice[] = [];
		client.onSessionEvent(event => {
			if (event.type === "agent_end") turns++;
			if (event.type === "notice") notices.push(event);
		});
		try {
			await client.start();
			// The first iteration is the operator's own prompt; only the automated replay is admitted.
			await client.loopStart("work", { iterations: 5 });
			await until(() => notices.length > 0, "the loop notice");
			expect(notices).toEqual([
				expect.objectContaining({
					level: "error",
					source: "loop",
					message: expect.stringContaining("Loop stopped, not completed: max-time:"),
				}),
			]);
			expect(turns).toBe(1);
			expect(await client.loopStatus()).toEqual({ active: false });
		} finally {
			await client.stop();
			await removeWithRetries(directory);
		}
	}, 30_000);
});
