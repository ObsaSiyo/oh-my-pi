/**
 * Token awareness: provider-reported usage kept apart from estimates, preflight estimates with
 * their uncertainty, and an explicit allowed/blocked decision. Tokens are not dollars, provider
 * quota or the context window; this reads the same ledger rows cost and budget use.
 */
import type { Usage } from "@oh-my-pi/pi-ai";
import { type BudgetScope, type BudgetUnit, budgetsDir, readEnvelope } from "./envelope-store";
import { BudgetLedger, type LedgerEntry } from "./ledger";
import { costLedgerDir } from "./operation";

/** Provider-reported tokens of one request; an absent field is unknown, never zero. */
export interface TokenReport {
	input?: number;
	output?: number;
	/** Reasoning tokens, a subset of `output`. */
	reasoning?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

const FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
export type TokenField = (typeof FIELDS)[number];

/** The report of `usage`: fields the provider did not give stay absent. */
export function tokenReportOf(usage: Usage): TokenReport {
	const report: TokenReport = {};
	if (Number.isFinite(usage.input)) report.input = usage.input;
	if (Number.isFinite(usage.output)) report.output = usage.output;
	if (usage.reasoningTokens !== undefined && Number.isFinite(usage.reasoningTokens)) {
		report.reasoning = usage.reasoningTokens;
	}
	if (Number.isFinite(usage.cacheRead)) report.cacheRead = usage.cacheRead;
	if (Number.isFinite(usage.cacheWrite)) report.cacheWrite = usage.cacheWrite;
	return report;
}

export interface TokenUsageReport {
	scope: BudgetScope | "session";
	/** The workflow id, or the root session id for an unlinked session. */
	id: string;
	/** Settled operations that carried a provider report. */
	measuredOps: number;
	/** Settled operations with no provider token report: unknown, not zero. */
	unknownOps: number;
	/** Reported totals; a field is a lower bound while it is listed in `unknownFields`. */
	totals: Required<TokenReport>;
	/** Fields at least one measured operation did not report. */
	unknownFields: TokenField[];
	/** Input + output + cache write: the tokens a goal budget counts (cache reads excluded). */
	billable: number;
	provenance: "provider-measured" | "unknown";
}

/** Token totals of ledger rows; each operation counts once (a duplicate settle row is ignored). */
export function tokenUsageOf(
	entries: readonly LedgerEntry[],
	scope: TokenUsageReport["scope"],
	id: string,
): TokenUsageReport {
	const totals: Required<TokenReport> = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
	const missing = new Set<TokenField>();
	const open = new Set<string>();
	let measuredOps = 0;
	let unknownOps = 0;
	for (const e of entries) {
		if (e.kind === "reserve") {
			open.add(e.operationId);
			continue;
		}
		if (!open.delete(e.operationId) || e.kind !== "settle") continue;
		if (!e.tokens) {
			unknownOps++;
			continue;
		}
		measuredOps++;
		for (const field of FIELDS) {
			const value = e.tokens[field];
			if (value === undefined) missing.add(field);
			else totals[field] += value;
		}
	}
	return {
		scope,
		id,
		measuredOps,
		unknownOps,
		totals,
		unknownFields: FIELDS.filter(f => missing.has(f)),
		billable: totals.input + totals.output + totals.cacheWrite,
		provenance: unknownOps > 0 ? "unknown" : "provider-measured",
	};
}

/** What the estimator was told about a request. */
export interface RequestParts {
	modelId: string;
	/** Effective system/developer/user text and tool outputs. */
	text: string[];
	images?: number;
	/** Provider-opaque replay data (encrypted reasoning, native compaction payloads). */
	opaque?: boolean;
	/** Projected response + reasoning allowance. */
	maxOutput: number;
}

export type EstimateUncertainty = "no-tokenizer" | "images" | "opaque-replay";

export interface TokenEstimate {
	input: number;
	output: number;
	total: number;
	/** Always an estimate: no tokenizer ships with omp, so counts are never exact. */
	exact: false;
	uncertainty: EstimateUncertainty[];
}

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1600;
const CACHE_LIMIT = 256;
const textTokens = new Map<string, number>();

function countText(modelId: string, text: string): number {
	const key = `${modelId}\0${Bun.hash(text).toString(36)}\0${text.length}`;
	const hit = textTokens.get(key);
	if (hit !== undefined) return hit;
	const tokens = Math.ceil(text.length / CHARS_PER_TOKEN);
	if (textTokens.size >= CACHE_LIMIT) textTokens.delete(textTokens.keys().next().value as string);
	textTokens.set(key, tokens);
	return tokens;
}

/** Estimate of the next request. Images and opaque replay data are flagged, never presented as exact text counts. */
export function estimateRequestTokens(parts: RequestParts): TokenEstimate {
	let input = 0;
	for (const text of parts.text) input += countText(parts.modelId, text);
	const uncertainty: EstimateUncertainty[] = ["no-tokenizer"];
	if (parts.images) {
		input += parts.images * IMAGE_TOKENS;
		uncertainty.push("images");
	}
	if (parts.opaque) uncertainty.push("opaque-replay");
	return { input, output: parts.maxOutput, total: input + parts.maxOutput, exact: false, uncertainty };
}

export interface TokenDecision {
	decision: "allowed" | "blocked";
	reason: string;
	/** Tokens still unreserved and unspent under the envelope; `undefined` without a token envelope. */
	remaining?: number;
	uncertainty: EstimateUncertainty[];
}

/**
 * Whether `estimate` fits `remaining` of a token envelope. Blocks only under an explicitly
 * approved hard policy; otherwise the same overrun is allowed and reported as advisory.
 */
export function decideTokenAdmission(args: {
	estimate: TokenEstimate;
	unit: BudgetUnit | undefined;
	remaining: number | undefined;
	hard: boolean;
}): TokenDecision {
	const { estimate, unit, remaining, hard } = args;
	const uncertainty = estimate.uncertainty;
	if (unit !== "tokens" || remaining === undefined) {
		return { decision: "allowed", reason: "no token envelope applies", uncertainty };
	}
	if (estimate.total <= remaining) {
		return { decision: "allowed", reason: `estimated ${estimate.total} tokens fit ${remaining} remaining`, remaining, uncertainty };
	}
	const text = `estimated ${estimate.total} tokens exceed ${remaining} remaining`;
	return hard
		? { decision: "blocked", reason: `${text}; hard admission is approved`, remaining, uncertainty }
		: { decision: "allowed", reason: `${text}; advisory only (no hard policy approved)`, remaining, uncertainty };
}

/** What a session needs to find its ledger. */
export interface TokenSessionManager {
	getWorkflowId?(): string | undefined;
	getSessionId(): string;
}

/** Reported tokens of the session's linked workflow, else of its root-session cost ledger. */
export async function sessionTokenUsage(
	sessionManager: TokenSessionManager,
	dirs: { budgets?: string; costs?: string } = {},
): Promise<TokenUsageReport> {
	const workflowId = sessionManager.getWorkflowId?.();
	if (workflowId) {
		const dir = dirs.budgets ?? budgetsDir();
		const read = await readEnvelope(workflowId, dir);
		const scope = read.state === "known" ? read.envelope.scope : "workflow";
		return tokenUsageOf(await new BudgetLedger(workflowId, dir).entries(), scope, workflowId);
	}
	const sessionId = sessionManager.getSessionId();
	return tokenUsageOf(await new BudgetLedger(sessionId, dirs.costs ?? costLedgerDir()).entries(), "session", sessionId);
}

/**
 * Whether a next request of `nextRequestTokens` may proceed. The owner-approved token envelope
 * ceiling is the hard admission the workflow gate already enforces, so it blocks here too;
 * without a token envelope the answer is allowed (nothing token-bound applies).
 */
export async function sessionTokenDecision(
	sessionManager: TokenSessionManager,
	nextRequestTokens: number,
	dir: string = budgetsDir(),
): Promise<TokenDecision> {
	const estimate: TokenEstimate = {
		input: nextRequestTokens,
		output: 0,
		total: nextRequestTokens,
		exact: false,
		uncertainty: ["no-tokenizer"],
	};
	const workflowId = sessionManager.getWorkflowId?.();
	const read = workflowId ? await readEnvelope(workflowId, dir) : undefined;
	if (!workflowId || read?.state !== "known" || read.envelope.unit !== "tokens" || read.envelope.status !== "active") {
		return decideTokenAdmission({ estimate, unit: undefined, remaining: undefined, hard: true });
	}
	const balance = await new BudgetLedger(workflowId, dir).balance(read.envelope.ceiling);
	return decideTokenAdmission({ estimate, unit: "tokens", remaining: balance.remaining, hard: true });
}
