import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IrcBus } from "../../src/irc/bus";
import {
	attachBotReceivers,
	attachLocalBotReceivers,
	type CollabDeps,
	createGroup,
	groupSend,
	sendHandoff,
} from "../../src/durable/collab";
import { appendBotEvent, openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";
import { openWakeQueue, type WakeQueue } from "../../src/durable/wakes";

let tmp: string;
let queue: WakeQueue;
let deps: CollabDeps;
let ids: string[];
let n = 0;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collab-"));
	const root = path.join(tmp, "bots");
	setBotsRoot(root);
	const store = openBotStore(root, () => 1000);
	ids = [];
	for (const name of ["a", "b", "c", "d", "e", "f", "g"])
		ids.push((await store.create({ name, role: "r", cwd: tmp })).id);
	queue = openWakeQueue({ root, now: () => 1000 });
	deps = {
		getBot: id => store.get(id),
		enqueueWake: (botId, input) => queue.enqueueWake(botId, input),
		appendBotEvent: (botId, type, data) => appendBotEvent(botId, type, data, { root }),
		groupsFile: path.join(root, "groups.json"),
		now: () => 1000,
		newId: () => `id${++n}`,
	};
});

afterEach(async () => {
	setBotsRoot(undefined);
	await fs.rm(tmp, { recursive: true, force: true });
});

const pendingFor = (id: string) => queue.list(id).filter(w => w.status === "pending");

describe("handoffs", () => {
	it("journals both sides and enqueues one message wake carrying text and artifacts", async () => {
		const art = { botId: ids[0], path: "artifacts/report.md", title: "report" };
		await sendHandoff(deps, { from: "a", to: "b", text: "please review", artifacts: [art], handoffId: "h1" });
		// a retried delivery of the same handoff must not wake the recipient twice
		await sendHandoff(deps, { from: "a", to: "b", text: "please review", artifacts: [art], handoffId: "h1" });

		const wakes = pendingFor(ids[1]);
		expect(wakes).toHaveLength(1);
		expect(wakes[0].source).toEqual({ kind: "message", ref: ids[0] });
		expect(wakes[0].prompt).toContain("please review");
		expect(wakes[0].prompt).toContain("artifacts/report.md");

		const out = (await readBotEvents(ids[0])).filter(e => e.type === "handoff_out");
		const inn = (await readBotEvents(ids[1])).filter(e => e.type === "handoff_in");
		expect(out[0].data).toMatchObject({ handoffId: "h1", to: ids[1], artifacts: [art] });
		expect(inn[0].data).toMatchObject({ handoffId: "h1", from: ids[0], wakeId: wakes[0].id });
	});

	it("rejects self handoffs and unknown recipients", async () => {
		await expect(sendHandoff(deps, { from: "a", to: "a", text: "x" })).rejects.toThrow();
		await expect(sendHandoff(deps, { from: "a", to: "nobody", text: "x" })).rejects.toThrow(/Unknown bot/);
	});
});

describe("groups", () => {
	it("holds 2–6 distinct bots", async () => {
		await expect(createGroup(deps, "solo", ["a"])).rejects.toThrow(/2–6/);
		await expect(createGroup(deps, "dup", ["a", "a"])).rejects.toThrow(/2–6/);
		await expect(createGroup(deps, "big", ["a", "b", "c", "d", "e", "f", "g"])).rejects.toThrow(/2–6/);
		expect((await createGroup(deps, "six", ["a", "b", "c", "d", "e", "f"])).members).toHaveLength(6);
		expect((await createGroup(deps, "two", ["a", "b"])).members).toEqual([ids[0], ids[1]]);
	});

	it("group-send hands off to every other member, only from a member", async () => {
		await createGroup(deps, "team", ["a", "b", "c"]);
		await expect(groupSend(deps, { group: "team", from: "d", text: "hi" })).rejects.toThrow(/not a member/);
		const sent = await groupSend(deps, { group: "team", from: "a", text: "hi" });
		expect(sent.map(h => h.to)).toEqual([ids[1], ids[2]]);
		expect(pendingFor(ids[0])).toHaveLength(0);
		expect(pendingFor(ids[1])).toHaveLength(1);
		expect(pendingFor(ids[2])).toHaveLength(1);
		expect((await readBotEvents(ids[0])).filter(e => e.type === "handoff_out")).toHaveLength(2);
	});
});

describe("IRC reachability", () => {
	it("a live session's IRC send to a bot id becomes a handoff wake", async () => {
		const bus = new IrcBus();
		const detach = attachBotReceivers(bus, deps, [ids[1]]);
		const receipt = await bus.handToReceiver(ids[1], { from: "0-Main", body: "from a session" });
		expect(receipt).toBeUndefined();
		const wakes = pendingFor(ids[1]);
		expect(wakes).toHaveLength(1);
		expect(wakes[0].source.ref).toBe("0-Main");
		expect((await readBotEvents(ids[1])).find(e => e.type === "handoff_in")?.data.from).toBe("0-Main");
		detach();
		expect(bus.hasReceiver(ids[1])).toBe(false);
	});
});

describe("local bot receivers", () => {
	it("a session message to a bot name becomes one handoff wake for that bot", async () => {
		const bus = new IrcBus();
		const store = openBotStore(path.join(tmp, "bots"));
		const other = () => {};
		bus.attachReceiver("c", other);
		const detach = await attachLocalBotReceivers(bus, { ...deps, listBots: () => store.list() });
		await bus.handToReceiver("b", { from: "0-Main", body: "hello by name" });
		expect(pendingFor(ids[1])).toHaveLength(1);
		expect(pendingFor(ids[1])[0].prompt).toContain("hello by name");
		await bus.handToReceiver("c", { from: "0-Main", body: "taken" });
		expect(pendingFor(ids[2])).toHaveLength(0);
		detach();
		expect(bus.hasReceiver("b")).toBe(false);
		expect(bus.hasReceiver(ids[1])).toBe(false);
		expect(bus.hasReceiver("c")).toBe(true);
	});

	it("attaches nothing when the bots dir is missing", async () => {
		const bus = new IrcBus();
		const empty = openBotStore(path.join(tmp, "none"));
		const detach = await attachLocalBotReceivers(bus, { ...deps, listBots: () => empty.list() });
		expect(bus.hasReceiver("a")).toBe(false);
		detach();
	});
});
