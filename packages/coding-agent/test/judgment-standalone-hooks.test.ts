import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAndLoadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as runnerModule from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { standaloneRequestHooks } from "@oh-my-pi/pi-coding-agent/judgment/standalone";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-6") as Model<Api>;

async function loadExtension(source: string) {
	const dir = TempDir.createSync("@omp-standalone-hooks-");
	const file = path.join(dir.path(), "ext.ts");
	await Bun.write(file, source);
	const loaded = await discoverAndLoadExtensions([file], dir.path(), undefined, [], { ambient: false });
	expect(loaded.errors).toEqual([]);
	return { dir, loaded };
}

function makeRegistry(): ModelRegistry {
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "key");
	const registry = new ModelRegistry(auth, "/nonexistent/standalone-hooks-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue([MODEL]);
	return registry;
}

afterEach(() => vi.restoreAllMocks());

describe("standalone judgment request hooks", () => {
	it("refuses a judgment blocked by request_admission before anything is sent", async () => {
		const { dir, loaded } = await loadExtension(`export default function (pi) {
	pi.on("request_admission", event => ({ block: true, reason: "no " + event.purpose, gate: "test-gate" }));
}`);
		try {
			const registry = makeRegistry();
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const settings = Settings.isolated({ modelRoles: { judge: `${MODEL.provider}/${MODEL.id}` } });
			const judge = new ChainJudge({
				settings,
				registry,
				purpose: "test",
				requestHooks: standaloneRequestHooks(loaded, dir.path(), registry, settings),
			});
			const run = vi.fn(async () => "answered");
			await expect(judge.withCandidate(run)).rejects.toThrow("Request refused by test-gate: no judgment");
			expect(run).not.toHaveBeenCalled();
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			dir.removeSync();
		}
	});

	it("builds no runner when no extension handles request hooks", async () => {
		const { dir, loaded } = await loadExtension(`export default function (pi) {
	pi.on("session_start", () => {});
}`);
		try {
			const ctor = vi.spyOn(runnerModule, "ExtensionRunner");
			expect(standaloneRequestHooks(loaded, dir.path(), makeRegistry())).toBeUndefined();
			expect(ctor).not.toHaveBeenCalled();
		} finally {
			dir.removeSync();
		}
	});
});
