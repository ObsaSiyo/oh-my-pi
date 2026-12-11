/**
 * Budget lifecycle events (reserve, settle, refuse, revise). The automation host forwards them
 * into its observation journal while it runs; with no listener attached, emitting is a no-op.
 */
export type BudgetEventKind =
	| "budget_reserve"
	| "budget_settle"
	| "budget_refused"
	| "budget_revised"
	/** A reservation a previous process left open; it stays reserved, its outcome is unknown. */
	| "budget_interrupted"
	/** Assistant messages of a resumed session with no ledger row; `amount` is their count. Never back-filled. */
	| "budget_historical_gap";

export interface BudgetEvent {
	kind: BudgetEventKind;
	workflowId?: string;
	/** Root session of a cost-ledger (unlinked) operation. */
	sessionId?: string;
	operationId?: string;
	gate?: string;
	reason?: string;
	amount?: number;
	revision?: number;
}

const listeners = new Set<(event: BudgetEvent) => void>();

/** Listen for budget events; returns the detach function. */
export function onBudgetEvent(listener: (event: BudgetEvent) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function emitBudgetEvent(event: BudgetEvent): void {
	for (const listener of listeners) listener(event);
}
