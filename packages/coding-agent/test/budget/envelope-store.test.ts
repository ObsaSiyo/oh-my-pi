import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	readEnvelope,
	reviseEnvelope,
	type WorkflowEnvelope,
	writeEnvelope,
} from "../../src/budget/envelope-store";

function makeEnvelope(overrides: Partial<WorkflowEnvelope> = {}): WorkflowEnvelope {
	return {
		workflowId: "wf-1",
		owner: "alice",
		scope: "workflow",
		unit: "usd",
		horizon: { start: "2026-01-01T00:00:00.000Z" },
		ceiling: 10,
		revision: 1,
		allowedEffects: ["read"],
		approvedAt: "2026-01-01T00:00:00.000Z",
		approvedBy: "alice",
		status: "active",
		...overrides,
	};
}

describe("envelope-store", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-budget-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("create/read/revise round-trip", async () => {
		const env = makeEnvelope();
		await writeEnvelope(env, dir);
		expect(await readEnvelope("wf-1", dir)).toEqual({ state: "known", envelope: env });
		const revised = await reviseEnvelope("wf-1", 1, { ceiling: 25, approvedBy: "bob" }, dir);
		expect(revised.revision).toBe(2);
		expect(revised.ceiling).toBe(25);
		expect(await readEnvelope("wf-1", dir)).toEqual({ state: "known", envelope: revised });
	});

	test("revise with stale revision throws", async () => {
		await writeEnvelope(makeEnvelope({ revision: 3 }), dir);
		await expect(reviseEnvelope("wf-1", 2, { ceiling: 1 }, dir)).rejects.toThrow(/revision mismatch/);
		const read = await readEnvelope("wf-1", dir);
		expect(read.state === "known" && read.envelope.ceiling).toBe(10);
	});

	test("unset, stale and unreadable read as unknown", async () => {
		expect(await readEnvelope("missing", dir)).toEqual({ state: "unknown", reason: "unset" });
		await writeEnvelope(
			makeEnvelope({ workflowId: "old", horizon: { start: "2020-01-01T00:00:00Z", end: "2020-02-01T00:00:00Z" } }),
			dir,
		);
		expect(await readEnvelope("old", dir)).toEqual({ state: "unknown", reason: "stale" });
		await Bun.write(path.join(dir, "bad.json"), "{not json");
		expect(await readEnvelope("bad", dir)).toEqual({ state: "unknown", reason: "unreadable" });
	});

	test("file mode is 0600 and dir 0700", async () => {
		const sub = path.join(dir, "budgets");
		await writeEnvelope(makeEnvelope(), sub);
		expect((await fs.stat(path.join(sub, "wf-1.json"))).mode & 0o777).toBe(0o600);
		expect((await fs.stat(sub)).mode & 0o777).toBe(0o700);
	});
});
