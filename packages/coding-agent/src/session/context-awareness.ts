/**
 * Context awareness: whether the next turn fits the model's window and, when it does not, which of
 * the installed maintenance methods to use and what that costs in disclosure and lost detail.
 * Pure decisions over facts the session already has; this adds no compactor, never resets, and
 * never runs an action (a plan that needs approval says so and waits).
 */
import type { CompactionMethod } from "./compaction";

export type Occupancy = "measured" | "estimated" | "unknown";
export type ContextUncertainty = "no-measurement" | "images" | "opaque-replay";

/** Fraction of the window beyond which an estimated (not measured) projection is not called a fit. */
export const ESTIMATED_FIT_LIMIT = 0.8;

export interface ContextFacts {
	/** Occupied context tokens now, when known. */
	tokens: number | undefined;
	/** The occupancy came from a provider-reported usage, not an estimate. */
	measured: boolean;
	contextWindow: number;
	/** Estimated tokens the next turn adds (prompt, tool outputs). */
	nextInputTokens: number;
	/** Output and reasoning headroom to keep free. */
	maxOutput: number;
	images?: boolean;
	/** Provider-opaque replay data is in context. */
	opaque?: boolean;
}

export interface ContextFit {
	/** `null`: not established (unknown or uncertain occupancy near the window). */
	fits: boolean | null;
	occupancy: Occupancy;
	currentTokens: number | null;
	projectedTokens: number | null;
	contextWindow: number;
	/** Window less projected tokens; `null` when occupancy is unknown. */
	headroom: number | null;
	uncertainty: ContextUncertainty[];
}

/** Projected next-turn fit. Images and opaque replay data make occupancy an estimate, never exact. */
export function projectNextTurn(facts: ContextFacts): ContextFit {
	const uncertainty: ContextUncertainty[] = [];
	if (facts.images) uncertainty.push("images");
	if (facts.opaque) uncertainty.push("opaque-replay");
	if (facts.tokens === undefined) {
		return {
			fits: null,
			occupancy: "unknown",
			currentTokens: null,
			projectedTokens: null,
			contextWindow: facts.contextWindow,
			headroom: null,
			uncertainty: ["no-measurement", ...uncertainty],
		};
	}
	const exact = facts.measured && uncertainty.length === 0;
	const projected = facts.tokens + facts.nextInputTokens + facts.maxOutput;
	const limit = exact ? facts.contextWindow : facts.contextWindow * ESTIMATED_FIT_LIMIT;
	return {
		fits: projected <= limit ? true : exact ? false : projected > facts.contextWindow ? false : null,
		occupancy: exact ? "measured" : "estimated",
		currentTokens: facts.tokens,
		projectedTokens: projected,
		contextWindow: facts.contextWindow,
		headroom: facts.contextWindow - projected,
		uncertainty,
	};
}

export interface MaintenanceDisclosure {
	/** Transcript content is sent to a model or provider. */
	sendsTranscript: boolean;
	/** The session journal or notes change. */
	modifiesJournal: boolean;
	/** Detail is dropped from what the model reads. */
	dropsDetail: boolean;
	/** Original content can be read back afterwards. */
	recoverable: boolean;
	note: string;
}

const LOCAL_RECOVERABLE: MaintenanceDisclosure = {
	sendsTranscript: false,
	modifiesJournal: true,
	dropsDetail: true,
	recoverable: true,
	note: "local reduction; originals stay readable through spill/archive references",
};

const DISCLOSURE: Record<CompactionMethod, MaintenanceDisclosure> = {
	shake: { ...LOCAL_RECOVERABLE, note: "local reduction; elided content stays readable through local:// spill references" },
	snapcompact: { ...LOCAL_RECOVERABLE, note: "local archival pass; history becomes bitmap frames, not the original text" },
	remote: {
		sendsTranscript: true,
		modifiesJournal: true,
		dropsDetail: true,
		recoverable: false,
		note: "provider-native compaction; the payload is opaque and only a compatible reader can replay it",
	},
	soft: {
		sendsTranscript: true,
		modifiesJournal: true,
		dropsDetail: true,
		recoverable: false,
		note: "model summary; original bytes are not restored by the summary",
	},
	handoff: {
		sendsTranscript: true,
		modifiesJournal: true,
		dropsDetail: true,
		recoverable: false,
		note: "notes-backed rollover through a model; the new context carries notes, not the original history",
	},
	spotlight: {
		sendsTranscript: true,
		modifiesJournal: true,
		dropsDetail: true,
		recoverable: false,
		note: "model-ranked pruning; pruned history is not recoverable from the new context",
	},
	smolscan: {
		sendsTranscript: true,
		modifiesJournal: true,
		dropsDetail: true,
		recoverable: false,
		note: "small-model scan; pruned history is not recoverable from the new context",
	},
};

/** Disclosure of `method`; unknown methods are treated as the most disclosing. */
export function maintenanceDisclosure(method: CompactionMethod): MaintenanceDisclosure {
	return DISCLOSURE[method] ?? DISCLOSURE.soft;
}

export interface MaintenancePlan {
	action: "none" | "compact" | "stop";
	reason: string;
	/** The method to run (`compact` only). */
	method?: CompactionMethod;
	/** Approval is needed before running: the action sends transcript data or drops detail (`compact` only). */
	requiresApproval?: boolean;
	disclosure?: MaintenanceDisclosure;
	/** A `stop` leaves the session and prompt intact for a retry. */
	recoverable?: boolean;
}

export interface MaintenanceInputs {
	fit: ContextFit;
	/** The installed `compaction.methodOrder`, tried in order. */
	methodOrder: readonly CompactionMethod[];
	/** Methods already tried that made no progress or failed; never repeated. */
	tried?: readonly CompactionMethod[];
	/** Notes-backed rollover (`handoff`) is enabled and the session has the tools it needs. */
	notesRolloverUsable: boolean;
	/** The active model can replay the native (`remote`) compaction state. */
	nativeReplayCompatible: boolean;
}

function usable(method: CompactionMethod, input: MaintenanceInputs): boolean {
	if (method === "handoff") return input.notesRolloverUsable;
	if (method === "remote") return input.nativeReplayCompatible;
	return true;
}

/**
 * The maintenance action for `fit`: none when the request fits or occupancy is unknown (nothing to
 * act on), else the first usable method of the installed order not yet tried. When none is left
 * the turn stops recoverably; it never falls back to a reset.
 */
export function planMaintenance(input: MaintenanceInputs): MaintenancePlan {
	if (input.fit.fits === true) return { action: "none", reason: "the next turn fits the context window" };
	if (input.fit.fits === null && input.fit.occupancy === "unknown") {
		return { action: "none", reason: "context occupancy is unknown; nothing measurable to reduce" };
	}
	const tried = new Set(input.tried ?? []);
	const method = input.methodOrder.find(m => !tried.has(m) && usable(m, input));
	if (!method) {
		return {
			action: "stop",
			reason: "no usable maintenance method is left; shorten the prompt or pick a larger-window model, then retry",
			recoverable: true,
		};
	}
	const disclosure = maintenanceDisclosure(method);
	return {
		action: "compact",
		method,
		requiresApproval: disclosure.sendsTranscript || disclosure.dropsDetail,
		disclosure,
		reason: input.fit.fits === false ? "the next turn would exceed the window" : "fit is not established (uncertain occupancy near the window)",
	};
}

export interface Continuity {
	status: "native" | "summary-only" | "unreadable";
	note: string;
}

/**
 * What a model or provider switch preserves: native compaction state replays only on a compatible
 * reader, a summary carries over as text, and an opaque payload no other reader can open is
 * unreadable unless its history fits the target window.
 */
export function continuityAfterSwitch(args: {
	hasNativeCompaction: boolean;
	targetCanReplayNative: boolean;
	historyFitsTarget: boolean;
}): Continuity {
	if (!args.hasNativeCompaction) return { status: "summary-only", note: "no native payload; the transcript carries over as text" };
	if (args.targetCanReplayNative) return { status: "native", note: "the target model replays the native compaction state" };
	return args.historyFitsTarget
		? { status: "summary-only", note: "the native payload is opaque to the target; only the readable history carries over" }
		: { status: "unreadable", note: "the native payload cannot be read by the target and the history behind it does not fit; explicit approval for a model change or reduction is required" };
}

/** Context facts a surface needs to decide (the pieces of `decideContext`). */
export interface ContextDecision {
	fit: ContextFit;
	plan: MaintenancePlan;
}

/** One decision from current facts; a due scheduled turn calls this with the then-current facts before admission. */
export function decideContext(facts: ContextFacts, inputs: Omit<MaintenanceInputs, "fit">): ContextDecision {
	const fit = projectNextTurn(facts);
	return { fit, plan: planMaintenance({ ...inputs, fit }) };
}
