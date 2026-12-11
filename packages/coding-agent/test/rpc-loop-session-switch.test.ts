import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

/** Resolves once `predicate` holds, polling briefly; fails the test on timeout. */
async function until(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
}

// A real RPC process: the loop, its condition child process and the session switch are the behaviour under test.
describe("RPC loop_start across a session switch", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-loop-switch-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "loop-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
	});

	afterEach(async () => {
		await client.stop();
		await removeWithRetries(directory);
	});

	test("new_session ends the old session's loop", async () => {
		await client.loopStart(
			"work",
			{ iterations: 3 },
			{ while: "touch started; while [ ! -f go ]; do sleep 0.02; done" },
		);
		await until(() => fs.exists(path.join(directory, "started")), "the condition to start");

		await client.newSession();
		expect(await client.loopStatus()).toEqual({ active: false });
		// The loop is gone, so a new one can start in the new session instead of failing as already active.
		await client.loopStart("again", { iterations: 1 });
	}, 30_000);
});
