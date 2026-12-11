import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session, RPC `loop_start` replay and loop-condition shell; the model always answers "pong".
const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("bundled test model missing");

const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));

const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry,
	settings: Settings.isolated({ "compaction.enabled": false }),
	model: MODEL,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});

const mock = createMockModel();
session.agent.streamFn = (model, context, options) => {
	mock.push({ content: ["pong"] });
	return mock.stream(model, context, options);
};
// LOOP_RPC_MAX_TIME_PASSED: the `--max-time` deadline has passed, so automated replays fail admission.
if (process.env.LOOP_RPC_MAX_TIME_PASSED) session.setMaxTimeDeadline(0);
await runRpcMode(session);
