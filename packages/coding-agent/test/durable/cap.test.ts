import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { botPolicy, DEFAULT_BOT_CAP_USD, migrateBotEnvelopes } from "../../src/durable/cap";
import { openBotStore } from "../../src/durable/store";

let tmp: string;
beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cap-"));
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

describe("per-bot cap", () => {
	it("migrates bots without an envelope onto $10 ones, once, leaving linked bots alone", async () => {
		const store = openBotStore(path.join(tmp, "bots"));
		await store.create({ name: "old", role: "r", cwd: tmp });
		await store.create({ name: "own", role: "r", cwd: tmp, workflowId: "custom" });
		const dir = path.join(tmp, "budgets");
		expect(await migrateBotEnvelopes(store, dir)).toEqual(["old"]);
		expect((await store.get("old"))?.workflowId).toBe("bot-old");
		expect((await store.get("own"))?.workflowId).toBe("custom");
		const envelope = JSON.parse(await Bun.file(path.join(dir, "bot-old.json")).text());
		expect(envelope).toMatchObject({ ceiling: DEFAULT_BOT_CAP_USD, unit: "usd", status: "active" });
		expect(await migrateBotEnvelopes(store, dir)).toEqual([]);
	});

	it("treats a record without a policy as frugal", () => {
		expect(botPolicy({})).toBe("frugal");
		expect(botPolicy({ policy: "standard" })).toBe("standard");
	});
});
