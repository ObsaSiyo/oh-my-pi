import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
let tempDir: TempDir;
let session: AgentSession | undefined;
const saved = process.env.OMP_BOT_WORKFLOW_ID;

afterAll(() => authStorage.close());
afterEach(async () => {
	if (saved === undefined) delete process.env.OMP_BOT_WORKFLOW_ID;
	else process.env.OMP_BOT_WORKFLOW_ID = saved;
	await session?.dispose();
	session = undefined;
	await tempDir.remove().catch(() => {});
});

async function start(sessionManager: SessionManager): Promise<AgentSession> {
	const cwd = tempDir.path();
	const settings = Settings.isolated({ "compaction.enabled": false });
	await settings.reloadForCwd(cwd);
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager,
		agentRegistry: new AgentRegistry(),
		authStorage,
		modelRegistry,
		settings,
		model,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	}));
	return session;
}

describe("a bot's child session and its envelope", () => {
	it("links a fresh session, and a resumed one, to the bot's workflow so its runs settle there", async () => {
		tempDir = TempDir.createSync("pi-bot-link-");
		process.env.OMP_BOT_WORKFLOW_ID = "bot-test-driven-bot-5usd";
		const first = await start(SessionManager.create(tempDir.path(), tempDir.path()));
		expect(first.sessionManager.getWorkflowId()).toBe("bot-test-driven-bot-5usd");
		const file = first.sessionManager.getSessionFile()!;
		await first.dispose();
		session = undefined;
		// Resumed under a different envelope (the owner re-linked the bot): the session follows the bot.
		process.env.OMP_BOT_WORKFLOW_ID = "bot-relinked";
		const resumed = await start(await SessionManager.open(file, tempDir.path()));
		expect(resumed.sessionManager.getWorkflowId()).toBe("bot-relinked");
	});

	it("leaves an ordinary session unlinked", async () => {
		tempDir = TempDir.createSync("pi-bot-link-");
		delete process.env.OMP_BOT_WORKFLOW_ID;
		const s = await start(SessionManager.inMemory(tempDir.path()));
		expect(s.sessionManager.getWorkflowId()).toBeUndefined();
	});
});
