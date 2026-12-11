/**
 * Minimum-spend policy (B8). `frugal` is the default for every envelope and bot: a budget is a
 * backstop, not a target. This module picks the cheapest capable model and lowest thinking level
 * for every role (as a settings overlay), and refuses subagents when little balance remains.
 */
import { type Api, getBundledModels, getBundledProviders, getSupportedEfforts, type Model } from "@oh-my-pi/pi-catalog";
import type { BudgetSnapshot } from "./visibility";
import type { EnvelopePolicy, WorkflowEnvelope } from "./envelope-store";

/** Chat roles a frugal overlay assigns (vision and tiny need special capabilities and keep the owner's choice). */
export const FRUGAL_ROLES = ["default", "smol", "slow", "plan", "commit", "task", "advisor", "widget", "memory"] as const;

/** Subagents are refused below this share of the ceiling or this many dollars, whichever is larger. */
export const SUBAGENT_MIN_SHARE = 0.1;
export const SUBAGENT_MIN_USD = 0.5;

/** An envelope's policy; envelopes written before B8 are frugal. */
export function envelopePolicy(envelope: Pick<WorkflowEnvelope, "policy"> | undefined): EnvelopePolicy {
	return envelope?.policy ?? "frugal";
}

export interface FrugalPick {
	model: Model<Api>;
	/** Lowest supported thinking level; undefined for a model without a controllable effort. */
	thinking?: string;
}

const price = (m: Model<Api>): number => m.cost.input + m.cost.output;

/**
 * The cheapest chat model that supports tools among `models` (price = input + output per million).
 * `prefer` breaks ties and wins a tie-level price toward the current provider; ties then go by id.
 */
export function pickFrugalModel(models: readonly Model<Api>[], opts: { prefer?: string } = {}): FrugalPick | undefined {
	const capable = models.filter(m => m.supportsTools !== false && (m.kind ?? "chat") === "chat" && price(m) > 0);
	capable.sort(
		(a, b) =>
			price(a) - price(b) ||
			Number(b.provider === opts.prefer) - Number(a.provider === opts.prefer) ||
			a.id.localeCompare(b.id),
	);
	const model = capable[0];
	if (!model) return undefined;
	const efforts = getSupportedEfforts(model);
	return { model, ...(efforts.length > 0 ? { thinking: efforts[0] } : {}) };
}

/** A settings overlay (`modelRoles`, `defaultThinkingLevel`) putting every chat role on `pick`. */
export function frugalOverlay(pick: FrugalPick, keep: { roles?: readonly string[] } = {}): Record<string, unknown> {
	const selector = `${pick.model.provider}/${pick.model.id}`;
	const kept = new Set(keep.roles ?? []);
	const roles = Object.fromEntries(FRUGAL_ROLES.filter(r => !kept.has(r)).map(r => [r, selector]));
	return { modelRoles: roles, ...(pick.thinking ? { defaultThinkingLevel: pick.thinking } : {}) };
}

/** Why a subagent is refused under this envelope, or undefined when it may run. */
export function subagentRefusal(
	envelope: WorkflowEnvelope | undefined,
	snapshot: Pick<BudgetSnapshot, "remaining" | "ceiling" | "unit">,
	running: number,
): string | undefined {
	if (!envelope || envelopePolicy(envelope) === "standard" && envelope.maxSubagents === undefined) return undefined;
	if (envelope.maxSubagents !== undefined && running >= envelope.maxSubagents)
		return `budget ${envelope.workflowId} allows at most ${envelope.maxSubagents} subagent${envelope.maxSubagents === 1 ? "" : "s"}`;
	if (envelopePolicy(envelope) === "frugal" && snapshot.unit === "usd") {
		const floor = Math.max(snapshot.ceiling * SUBAGENT_MIN_SHARE, SUBAGENT_MIN_USD);
		if (snapshot.remaining < floor)
			return `budget ${envelope.workflowId} has $${snapshot.remaining.toFixed(2)} left, below the $${floor.toFixed(2)} a subagent needs under the frugal policy`;
	}
	return undefined;
}

/** Every bundled chat model, for {@link pickFrugalModel} when no live registry is at hand. */
export function bundledModels(): Model<Api>[] {
	return getBundledProviders().flatMap(p => getBundledModels(p));
}

/**
 * The frugal overlay as config.yml text (JSON is valid YAML) for `--config`, or undefined when the
 * owner chose explicitly (`model` or any `modelRoles`) or no model qualifies.
 */
export function frugalConfigText(
	models: readonly Model<Api>[],
	opts: { policy?: EnvelopePolicy; prefer?: string; explicitModel?: boolean; explicitRoles?: boolean } = {},
): string | undefined {
	if ((opts.policy ?? "frugal") !== "frugal" || opts.explicitModel || opts.explicitRoles) return undefined;
	const pick = pickFrugalModel(models, { prefer: opts.prefer });
	return pick ? JSON.stringify(frugalOverlay(pick)) : undefined;
}
