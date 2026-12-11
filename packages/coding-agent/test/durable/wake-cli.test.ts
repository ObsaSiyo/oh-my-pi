import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Automation from "../../src/commands/automation";
import { openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";
import { openWakeQueue } from "../../src/durable/wakes";

let tmp: string;
let root: string;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wake-cli-")));
	root = path.join(tmp, "bots");
	setBotsRoot(root);
});
afterEach(() => {
	setBotsRoot(undefined);
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function omp(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const o = spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
	const e = spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true));
	try {
		process.exitCode = 0;
		await new Automation(argv, { bin: "omp", version: "0.0.0", commands: new Map() }).run();
		const code = Number(process.exitCode ?? 0);
		process.exitCode = 0;
		return { code, out: out.join(""), err: err.join("") };
	} finally {
		o.mockRestore();
		e.mockRestore();
	}
}

async function setup() {
	const store = openBotStore(root);
	const a = await store.create({ name: "alpha", role: "r", cwd: tmp });
	const b = await store.create({ name: "beta", role: "r", cwd: tmp });
	const queue = openWakeQueue({ root });
	const w = (botId: string, prompt: string, dueAt: number) =>
		queue.enqueueWake(botId, { dueAt, source: { kind: "manual" }, prompt, requestId: prompt });
	return { a, b, queue, w };
}

describe("wake-cancel and wake-retime", () => {
	it("cancels a pending wake and journals wake_cancelled tagged with the bot", async () => {
		const { a, w } = await setup();
		const wake = w(a.id, "later", Date.now() + 60_000);
		const res = await omp("wake-cancel", wake.id, "--json");
		expect(res.code).toBe(0);
		expect(openWakeQueue({ root }).get(wake.id)?.status).toBe("cancelled");
		const events = await readBotEvents(a.id, { root });
		expect(events.find(e => (e.type as string) === "wake_cancelled")?.data).toMatchObject({ wakeId: wake.id });
	});

	it("refuses delivering and delivered wakes with a clear error, and wrong-bot ids", async () => {
		const { a, b, queue, w } = await setup();
		const d = w(a.id, "running", 1);
		queue.markDelivering(d.id);
		const refused = await omp("wake-cancel", d.id);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("is delivering; only a pending wake can be cancelled");
		queue.markDelivered(d.id);
		expect((await omp("wake-cancel", d.id)).err).toContain("is delivered");
		const other = w(b.id, "beta wake", Date.now() + 1000);
		const wrong = await omp("wake-cancel", other.id, "--bot", "alpha");
		expect(wrong.code).toBe(1);
		expect(wrong.err).toContain("Unknown wake");
		expect((await omp("wake-cancel", "nope")).code).toBe(1);
		expect(openWakeQueue({ root }).get(other.id)?.status).toBe("pending");
	});

	it("retimes a pending wake to an epoch or a delay, reordering delivery", async () => {
		const { a, w } = await setup();
		const first = w(a.id, "first", 1_000);
		const second = w(a.id, "second", 2_000);
		expect((await omp("wake-retime", first.id, "--at", "5000")).code).toBe(0);
		const queue = openWakeQueue({ root });
		expect(queue.list(a.id).map(x => x.id)).toEqual([second.id, first.id]);
		const before = Date.now();
		expect((await omp("wake-retime", second.id, "--in", "10m")).code).toBe(0);
		const moved = openWakeQueue({ root }).get(second.id)!;
		expect(moved.dueAt).toBeGreaterThanOrEqual(before + 600_000);
		expect((await omp("wake-retime", second.id)).code).toBe(2);
		expect((await omp("wake-retime", second.id, "--at", "1", "--in", "1m")).code).toBe(2);
		expect((await readBotEvents(a.id, { root })).some(e => (e.type as string) === "wake_retimed")).toBe(true);
	});

	it("refuses to retime a settled wake", async () => {
		const { a, queue, w } = await setup();
		const wake = w(a.id, "x", 1);
		queue.markDelivering(wake.id);
		expect((await omp("wake-retime", wake.id, "--in", "1m")).err).toContain("only a pending wake can be retimed");
	});
});
