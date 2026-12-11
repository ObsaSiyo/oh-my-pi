import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { botUsageTotals } from "../../src/durable/usage";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AdapterDeps,
	addToken,
	createAdapterHandler,
	readAdapterConfig,
	setAdapterEnabled,
	startHttpAdapter,
	tokensFile,
} from "../../src/durable/http-adapter";
import { decide, getInboxItem, openInboxItem, pending } from "../../src/durable/inbox";
import { openBotStore, setBotsRoot } from "../../src/durable/store";
import type { WakeRecord } from "../../src/durable/types";
import { openWakeQueue, type WakeQueue } from "../../src/durable/wakes";

let tmp: string;
let root: string;
let queue: WakeQueue;
let deps: AdapterDeps;
let a: string;
let b: string;
let clock = 1000;
let hooks: Array<{ botId: string; name: string; requestId?: string }>;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-http-"));
	root = path.join(tmp, "bots");
	setBotsRoot(root);
	const store = openBotStore(root);
	a = (await store.create({ name: "a", role: "r", cwd: tmp })).id;
	b = (await store.create({ name: "b", role: "r", cwd: tmp })).id;
	queue = openWakeQueue({ root, now: () => clock });
	hooks = [];
	deps = {
		botsRoot: root,
		getBot: id => store.get(id),
		listBots: () => store.list(),
		status: async id => ({ id, name: "a", state: "idle", usage: botUsageTotals([]) }),
		enqueueWake: (id, input) => queue.enqueueWake(id, input),
		pending: id => pending(id, { root }),
		decide: (id, approve, by) => decide(id, approve, by, { root }),
		fireWebhook: (botId, name, _payload, requestId) => {
			if (name !== "deploy") return undefined;
			hooks.push({ botId, name, requestId });
			return queue.enqueueWake(botId, {
				dueAt: clock,
				source: { kind: "trigger", ref: name },
				prompt: "hook",
				requestId: requestId ?? `hook-${hooks.length}`,
			});
		},
		now: () => clock,
		rateLimit: 3,
	};
});

afterEach(async () => {
	setBotsRoot(undefined);
	await fs.rm(tmp, { recursive: true, force: true });
});

const call = (handler: (r: Request) => Promise<Response>, method: string, p: string, token?: string, body?: unknown) =>
	handler(
		new Request(`http://127.0.0.1${p}`, {
			method,
			headers: token ? { authorization: `Bearer ${token}` } : {},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);

describe("tokens and config", () => {
	it("is disabled by default and refuses to start until enabled", async () => {
		expect((await readAdapterConfig(root)).enabled).toBe(false);
		await expect(startHttpAdapter(deps)).rejects.toThrow(/disabled/);
	});

	it("binds 127.0.0.1 only once enabled", async () => {
		await setAdapterEnabled(root, true);
		const server = await startHttpAdapter(deps, { port: 0 });
		try {
			expect(server.hostname).toBe("127.0.0.1");
		} finally {
			server.stop(true);
		}
	});

	it("stores tokens hashed with mode 0600", async () => {
		const { token } = await addToken(root, { label: "phone", bots: [a], ops: ["status"] });
		const file = tokensFile(root);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect(await Bun.file(file).text()).not.toContain(token);
	});
});

describe("requests", () => {
	it("rejects missing, wrong and out-of-scope tokens", async () => {
		const { token } = await addToken(root, { label: "phone", bots: [a], ops: ["status"] });
		const h = createAdapterHandler(deps);
		expect((await call(h, "GET", `/bots/${a}/status`)).status).toBe(401);
		expect((await call(h, "GET", `/bots/${a}/status`, "ompb_wrong")).status).toBe(401);
		expect((await call(h, "GET", `/bots/${b}/status`, token)).status).toBe(403);
		expect((await call(h, "POST", `/bots/${a}/messages`, token, { text: "x", requestId: "r" })).status).toBe(403);
		expect((await call(h, "GET", `/bots/${a}/status`, token)).status).toBe(200);
	});

	it("rate-limits per token within the window", async () => {
		const { token } = await addToken(root, { label: "phone", bots: ["*"], ops: ["list"] });
		const h = createAdapterHandler(deps);
		for (let i = 0; i < 3; i++) expect((await call(h, "GET", "/bots", token)).status).toBe(200);
		expect((await call(h, "GET", "/bots", token)).status).toBe(429);
		clock += 60_000;
		expect((await call(h, "GET", "/bots", token)).status).toBe(200);
	});

	it("send enqueues one message wake per requestId", async () => {
		const { token } = await addToken(root, { label: "phone", bots: [a], ops: ["send"] });
		const h = createAdapterHandler(deps);
		expect((await call(h, "POST", `/bots/${a}/messages`, token, { text: "hi" })).status).toBe(400);
		for (let i = 0; i < 2; i++)
			expect((await call(h, "POST", `/bots/${a}/messages`, token, { text: "hi", requestId: "r1" })).status).toBe(
				202,
			);
		const wakes = queue.list(a).filter((w: WakeRecord) => w.status === "pending");
		expect(wakes).toHaveLength(1);
		expect(wakes[0].source).toEqual({ kind: "message", ref: "http:phone" });
	});

	it("inbox decisions go through decide, recorded as decided by the token label", async () => {
		const item = await openInboxItem(a, { kind: "routine", title: "t", effect: "e", ttlMs: 60_000 }, { root });
		const other = await openInboxItem(b, { kind: "routine", title: "t", effect: "e", ttlMs: 60_000 }, { root });
		const { token } = await addToken(root, { label: "phone", bots: [a], ops: ["inbox", "decide"] });
		const h = createAdapterHandler(deps);
		const listed = (await (await call(h, "GET", `/bots/${a}/inbox`, token)).json()) as { items: { id: string }[] };
		expect(listed.items.map(i => i.id)).toEqual([item.id]);
		expect((await call(h, "POST", `/inbox/${other.id}`, token, { approve: true })).status).toBe(403);
		expect((await call(h, "POST", `/inbox/${item.id}`, token, { approve: true })).status).toBe(200);
		expect(await getInboxItem(item.id, { root })).toMatchObject({ status: "approved", decidedBy: "token:phone" });
		expect((await getInboxItem(other.id, { root }))?.status).toBe("pending");
	});

	it("webhook fires one wake and unknown hooks 404", async () => {
		const { token } = await addToken(root, { label: "ci", bots: [a], ops: ["webhook"] });
		const h = createAdapterHandler(deps);
		expect((await call(h, "POST", `/hooks/${a}/nope`, token, {})).status).toBe(404);
		expect((await call(h, "POST", `/hooks/${b}/deploy`, token, {})).status).toBe(403);
		expect((await call(h, "POST", `/hooks/${a}/deploy`, token, { ref: "main" })).status).toBe(202);
		expect(hooks).toHaveLength(1);
		expect(queue.list(a).filter(w => w.source.kind === "trigger")).toHaveLength(1);
	});

	it("redacts secrets in responses", async () => {
		const { token } = await addToken(root, { label: "phone", bots: [a], ops: ["status"] });
		deps.status = async id => ({
			id,
			name: "a",
			state: "idle",
			usage: botUsageTotals([]),
			lastResult: { ts: 1, data: { apiKey: "sk-live" } },
		});
		const res = await call(createAdapterHandler(deps), "GET", `/bots/${a}/status`, token);
		expect(await res.text()).not.toContain("sk-live");
	});
});
