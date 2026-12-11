/**
 * Contract between the interactive host and the observation modules (`observe-*.ts`).
 *
 * Each module reads one of omp's existing sources (session events, the agent registry and
 * task progress, the async job manager, the todo state, request traces, logs), feeds what
 * changes into the shared {@link ObservationJournal}, and serves read ops from the live
 * source. Modules never keep a second copy of that state.
 */
import type { AgentSession } from "../session/agent-session";
import type { ObservationOps } from "./local-endpoint";
import type { ObservationJournal } from "./observation";

/** Outcome of a confirmation dialog raised at the host terminal. */
export type ApprovalOutcome = "ok" | "busy" | "denied" | "stale";

export interface ObservationContext {
	journal: ObservationJournal;
	/** The live session the host currently shows (changes on `/new` and resume). */
	session(): AgentSession;
	sessionId(): string;
	/**
	 * Ask the person at the host; one dialog at a time. The dialog is recorded as an approval
	 * (`approvalId`, kind, effect, final state) in `status` and the journal.
	 */
	approve(kind: string, title: string, message: string): Promise<ApprovalOutcome>;
	/**
	 * Stop the current run the way the host's own interrupt does: goal continuation and loop
	 * replay stop first, so the aborted turn does not immediately start another.
	 */
	interrupt(): Promise<InterruptOutcome>;
}

export interface InterruptOutcome {
	wasStreaming: boolean;
	/** What else stopped besides the run (e.g. `goal_continuation`, `loop`). */
	stopped: string[];
}

export interface ObservationModule {
	/** Ops this module serves; names are unique across modules. */
	ops: ObservationOps;
	/** Fields this module adds to `status`, read from the live source at call time. */
	status?(): Record<string, unknown>;
	/** Subscribe the module's feeds; returns the unsubscribe. Called once per endpoint start. */
	attach(): () => void;
}
