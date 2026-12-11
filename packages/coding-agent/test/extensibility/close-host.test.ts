import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createCloseHost, readCloseAllowlist } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/close-host";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "close-host-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

const request = { operationId: "op-1", revision: "abc", project: "omp" };

describe("close host", () => {
	it("runs only allowlisted checks and reports a failing one as failed", () => {
		const host = createCloseHost({
			allowlist: () => [
				{ id: "good", argv: ["true"], cwd: dir },
				{ id: "bad", argv: ["false"], cwd: dir },
			],
			confirm: async () => true,
		});
		expect(host.checks()).toEqual(["good", "bad"]);
		expect(host.run("good").ok).toBe(true);
		expect(host.run("bad").ok).toBe(false);
		expect(host.run("rm-rf")).toEqual({ ok: false, output: "check rm-rf is not in the host allowlist" });
	});

	it("authorizes only on owner approval, and never with an empty allowlist", async () => {
		const check = [{ id: "c", argv: ["true"], cwd: dir }];
		const prompts: string[] = [];
		const approve = createCloseHost({ allowlist: () => check, confirm: async (_t, m) => (prompts.push(m), true) });
		expect(await approve.authorize(request)).toBe(true);
		expect(prompts[0]).toContain("op-1");
		const deny = createCloseHost({ allowlist: () => check, confirm: async () => false });
		expect(await deny.authorize(request)).toBe(false);
		const throwing = createCloseHost({
			allowlist: () => check,
			confirm: async () => {
				throw new Error("no ui");
			},
		});
		expect(await throwing.authorize(request)).toBe(false);
		const empty = createCloseHost({ allowlist: () => [], confirm: async () => true });
		expect(await empty.authorize(request)).toBe(false);
	});

	it("ignores malformed allowlist entries and a missing file", async () => {
		const file = path.join(dir, "checks.json");
		expect(readCloseAllowlist(file)).toEqual([]);
		await Bun.write(
			file,
			JSON.stringify([
				{ id: "ok", argv: ["true"], cwd: dir },
				{ id: "relative", argv: ["true"], cwd: "rel" },
				{ id: "bad id!", argv: ["true"], cwd: dir },
				{ id: "empty", argv: [], cwd: dir },
			]),
		);
		expect(readCloseAllowlist(file).map(c => c.id)).toEqual(["ok"]);
	});
});
