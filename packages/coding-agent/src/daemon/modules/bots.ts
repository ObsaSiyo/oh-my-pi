/**
 * `bots` module: the durable-agent supervisor (D4) as one global daemon unit.
 *
 * The unit hosts the {@link Supervisor} loop. Its RPC children are daemon-managed raw-fd
 * children, so they keep running across an in-place re-exec: the unit's snapshot carries their
 * handles and `restore` re-adopts them. A run whose child did not survive ends as interrupted.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { hostSupervisor, type Supervisor, type SupervisorSnapshot } from "../../durable/runner";
import type { DaemonModule, ModuleContext, ModuleUnit } from "../module";
import type { UnitPolicy } from "../protocol";

export const BOTS_MODULE_KIND = "bots";
export const BOTS_MODULE_VERSION = 1;
/** Key of the single global supervisor unit. */
export const BOTS_SUPERVISOR_KEY = "supervisor";

const POLICY: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" };

class SupervisorUnit implements ModuleUnit {
	label = "bot supervisor";
	readonly ready: Promise<void>;
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	#supervisor: Supervisor | undefined;
	#release: (() => void) | undefined;

	constructor(context: ModuleContext, unitId: string, restore?: SupervisorSnapshot) {
		this.exited = this.#exit.promise;
		this.ready = hostSupervisor({
			mode: "daemon",
			host: {
				spawn: spec => context.spawn(spec),
				adoptChild: state => context.adoptChild(state),
				onChange: () => context.changed(unitId),
			},
			restore,
		}).then(hosted => {
			this.#supervisor = hosted.supervisor;
			this.#release = hosted.release;
		});
	}

	pids(): number[] {
		return this.#supervisor?.pids() ?? [];
	}

	busy(): boolean {
		return this.#supervisor?.busy() ?? false;
	}

	attach(): void {
		throw new Error("The bot supervisor has no tunnels");
	}

	/**
	 * Before a re-exec or stop: free the per-user lock so the successor image can take it. The
	 * daemon pauses the children's output itself; the old image never reads them again.
	 */
	async flush(): Promise<void> {
		this.#release?.();
		this.#release = undefined;
	}

	snapshot(): unknown {
		return this.#supervisor?.snapshot();
	}

	async stop(reason: string): Promise<void> {
		await this.#supervisor?.stop(reason);
		this.#release?.();
		this.#release = undefined;
		this.#exit.resolve({ reason });
	}
}

function parseSnapshot(state: unknown): SupervisorSnapshot | undefined {
	if (!isRecord(state) || !Array.isArray(state.sessions)) return undefined;
	const sessions: SupervisorSnapshot["sessions"] = [];
	for (const entry of state.sessions) {
		if (!isRecord(entry) || typeof entry.botId !== "string" || !isRecord(entry.child)) continue;
		const { pid, startedAt, stdin, stdout, stderr } = entry.child;
		if (![pid, startedAt, stdin, stdout, stderr].every(n => typeof n === "number")) continue;
		const run = entry.run;
		sessions.push({
			botId: entry.botId,
			child: {
				pid: Number(pid),
				startedAt: Number(startedAt),
				stdin: Number(stdin),
				stdout: Number(stdout),
				stderr: Number(stderr),
			},
			...(isRecord(run) && typeof run.wakeId === "string" && typeof run.requestId === "string"
				? { run: { wakeId: run.wakeId, requestId: run.requestId } }
				: {}),
		});
	}
	return { sessions };
}

/** Durable-agent supervisor: one global unit (key {@link BOTS_SUPERVISOR_KEY}). */
export const botsModule: DaemonModule = {
	kind: BOTS_MODULE_KIND,
	version: BOTS_MODULE_VERSION,
	policy: () => POLICY,
	open: (context, request) => new SupervisorUnit(context, request.unitId),
	async restore(context, request, state) {
		return new SupervisorUnit(context, request.unitId, parseSnapshot(state) ?? { sessions: [] });
	},
};
