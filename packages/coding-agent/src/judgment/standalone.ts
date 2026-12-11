/**
 * Judge for commands that run outside an agent session (`omp find`, `omp stats`,
 * the git TUI's AI staging): project settings, a fresh auth store, the model
 * registry, and CLI extension providers, resolved the same way everywhere.
 */
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { ExtensionRunner } from "../extensibility/extensions/runner";
import type { LoadExtensionsResult } from "../extensibility/extensions/types";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { createRequestHooks, type RequestHooks } from "../session/request-hooks";
import { SessionManager } from "../session/session-manager";
import { type ChainJudge, type JudgeDeps, resolveJudge, sharedJudgmentCache } from ".";

export interface StandaloneJudge {
	judge: ChainJudge;
	/** The project settings the judge was resolved from, for the command's own options. */
	settings: Settings;
	/** Another judge over the same registry, session, and cache that tries `leadModel` first. */
	leadJudge(leadModel: string): ChainJudge;
	/** Release the auth store; the judge must not be used afterwards. */
	close(): void;
}

const REQUEST_HOOK_EVENTS = ["request_admission", "provider_frame"] as const;

/**
 * `request_admission`/`provider_frame` hooks for session-less judgments: a runner over an
 * in-memory session (as `omp models` does), built only when a loaded extension handles either
 * event. No session means no spend, so admission reports `spentUsd: 0` and no cap.
 */
export function standaloneRequestHooks(
	loaded: Pick<LoadExtensionsResult, "extensions" | "runtime">,
	cwd: string,
	registry: ModelRegistry,
	settings?: Settings,
): RequestHooks | undefined {
	const hooked = loaded.extensions.some(extension =>
		REQUEST_HOOK_EVENTS.some(type => (extension.handlers.get(type)?.length ?? 0) > 0),
	);
	if (!hooked) return undefined;
	const runner = new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		cwd,
		SessionManager.inMemory(cwd),
		registry,
		undefined,
		settings,
	);
	return createRequestHooks(
		runner,
		() => undefined,
		() => undefined,
	);
}

/**
 * Resolve the `judge` role chain for `cwd`'s project settings and extensions.
 * No session ledger exists here, so `purpose` only labels telemetry; native
 * answers still go through the shared answer cache. Extension `request_admission`
 * and `provider_frame` handlers see each attempt with purpose `"judgment"`.
 */
export async function openStandaloneJudge(cwd: string, purpose: string): Promise<StandaloneJudge> {
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		const registry = new ModelRegistry(authStorage);
		await registry.refresh();
		const loaded = await loadCliExtensionProviders(registry, settings, cwd);
		const deps: JudgeDeps = {
			settings,
			registry,
			sessionId: Bun.randomUUIDv7(),
			purpose,
			cache: sharedJudgmentCache(),
			requestHooks: standaloneRequestHooks(loaded, cwd, registry, settings),
		};
		return {
			judge: resolveJudge(deps),
			settings,
			leadJudge: leadModel => resolveJudge({ ...deps, leadModel }),
			close: () => authStorage.close(),
		};
	} catch (error) {
		authStorage.close();
		throw error;
	}
}
