import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listArtifacts, readArtifact, recordArtifact } from "../../src/durable/artifacts";
import { openBotStore, readBotEvents, setBotsRoot } from "../../src/durable/store";

let root: string;
let botId: string;
let clock = 100;
const now = () => ++clock;
beforeEach(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "bots-"));
	setBotsRoot(root);
	botId = (await openBotStore().create({ name: "alpha", role: "r", cwd: "/tmp" })).id;
});
afterEach(() => {
	setBotsRoot(undefined);
	fs.rmSync(root, { recursive: true, force: true });
});

describe("bot artifacts", () => {
	it("versions content with provenance and reopens current or older versions", async () => {
		const v1 = await recordArtifact(
			botId,
			{ name: "report.md", content: "draft", provenance: { runId: "run-1", toolCallId: "t1" } },
			{ now },
		);
		const v2 = await recordArtifact(
			botId,
			{ name: "report.md", content: "final", provenance: { runId: "run-2" } },
			{ now },
		);
		expect([v1.version, v2.version]).toEqual([1, 2]);
		const current = await readArtifact(botId, "report.md");
		expect(current.content.toString()).toBe("final");
		expect(current.version.provenance).toEqual({ runId: "run-2" });
		const old = await readArtifact(botId, "report.md", 1);
		expect(old.content.toString()).toBe("draft");
		expect(old.version.provenance.toolCallId).toBe("t1");
		const list = await listArtifacts(botId);
		expect(list.map(a => [a.name, a.versions.length, a.current])).toEqual([["report.md", 2, 2]]);
		const events = (await readBotEvents(botId)).filter(e => e.type === "artifact");
		expect(events.map(e => e.data.version)).toEqual([1, 2]);
	});

	it("copies a file and records its sha256", async () => {
		const src = path.join(root, "src.txt");
		fs.writeFileSync(src, "hello");
		const v = await recordArtifact(botId, { name: "src.txt", sourcePath: src, provenance: {} });
		expect(v.sha256).toBe(new Bun.CryptoHasher("sha256").update("hello").digest("hex"));
		fs.writeFileSync(src, "changed");
		expect((await readArtifact(botId, "src.txt")).content.toString()).toBe("hello");
	});

	it("rejects unknown artifacts and path-like names", async () => {
		await expect(readArtifact(botId, "nope")).rejects.toThrow(/No artifact/);
		await expect(recordArtifact(botId, { name: "../x", content: "a", provenance: {} })).rejects.toThrow(/name/);
	});
});
