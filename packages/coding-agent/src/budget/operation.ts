import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import type { LedgerEntry } from "./ledger";

/** What sent a model request: the session's own turn, a subagent, or a side/retry/scheduled path. */
export const OPERATION_CHANNELS = [
	"main",
	"subagent",
	"side:compaction",
	"side:advisor",
	"side:background",
	"retry",
	"scheduled",
	"loop",
] as const;

export type OperationChannel = (typeof OPERATION_CHANNELS)[number];

export function isOperationChannel(value: unknown): value is OperationChannel {
	return typeof value === "string" && (OPERATION_CHANNELS as readonly string[]).includes(value);
}

/** Attribution of one ledger operation. */
export interface OperationTag {
	/** Session that sent the request (a subagent's own id, not its root's). */
	readonly sessionId?: string;
	readonly parentOperationId?: string;
	readonly channel: OperationChannel;
}

const scope = new AsyncLocalStorage<OperationChannel>();

/** Runs `run` so every model request it sends is attributed to `channel` (innermost scope wins). */
export function withOperationChannel<T>(channel: OperationChannel, run: () => T): T {
	return scope.run(channel, run);
}

/** `fn` with every call run inside {@link withOperationChannel}(`channel`). */
export function inOperationChannel<A extends unknown[], R>(
	channel: OperationChannel,
	fn: (...args: A) => R,
): (...args: A) => R {
	return (...args) => scope.run(channel, () => fn(...args));
}

/**
 * The tag of a request sent now. An enclosing `side:*` scope ({@link withOperationChannel}) always
 * wins; a subagent's own requests stay `subagent` under any other scope (a parent's retry turn
 * leaks its scope into in-process children); otherwise the scope (e.g. `retry`) overrides the
 * sender's default. The sender's session id and parent operation are kept.
 */
export function resolveOperationTag(defaults: Partial<OperationTag> | undefined): OperationTag {
	const ambient = scope.getStore();
	const channel =
		ambient?.startsWith("side:") || defaults?.channel !== "subagent"
			? (ambient ?? defaults?.channel ?? "main")
			: "subagent";
	return {
		channel,
		...(defaults?.sessionId !== undefined ? { sessionId: defaults.sessionId } : {}),
		...(defaults?.parentOperationId !== undefined ? { parentOperationId: defaults.parentOperationId } : {}),
	};
}

/** Directory of per-root-session cost ledgers (sessions with no workflow link): `<config root>/costs`. */
export function costLedgerDir(): string {
	return path.join(getConfigRootDir(), "costs");
}

export interface OperationTotal {
	readonly operationId: string;
	readonly channel: OperationChannel | undefined;
	readonly sessionId: string | undefined;
	readonly parentOperationId: string | undefined;
	/** Settled amount; `undefined` while open, released, or settled as unknown. */
	readonly amount: number | undefined;
	readonly state: "open" | "settled" | "unknown" | "released";
}

export interface OperationTotals {
	/** Sum of every settled operation's amount, each operation counted once. */
	readonly total: number;
	readonly byChannel: Partial<Record<OperationChannel | "untagged", number>>;
	readonly operations: OperationTotal[];
}

/**
 * Totals of a ledger by operation and channel. Each operation id contributes once, from its own
 * settle; a child's spend lives under the child's operation, never added to its parent's.
 */
export function operationTotals(entries: readonly LedgerEntry[]): OperationTotals {
	const ops = new Map<string, OperationTotal>();
	for (const e of entries) {
		const prior = ops.get(e.operationId);
		if (e.kind === "reserve") {
			if (prior) continue;
			ops.set(e.operationId, {
				operationId: e.operationId,
				channel: e.channel,
				sessionId: e.sessionId,
				parentOperationId: e.parentOperationId,
				amount: undefined,
				state: "open",
			});
			continue;
		}
		if (!prior || prior.state !== "open") continue;
		if (e.kind === "release") {
			ops.set(e.operationId, { ...prior, state: "released" });
			continue;
		}
		const known = e.provenance !== "unknown";
		ops.set(e.operationId, { ...prior, amount: known ? e.amount : undefined, state: known ? "settled" : "unknown" });
	}
	let total = 0;
	const byChannel: Partial<Record<OperationChannel | "untagged", number>> = {};
	for (const op of ops.values()) {
		if (op.amount === undefined) continue;
		total += op.amount;
		const key = op.channel ?? "untagged";
		byChannel[key] = (byChannel[key] ?? 0) + op.amount;
	}
	return { total, byChannel, operations: [...ops.values()] };
}

/**
 * Assistant messages of `sessionId` sent before its first ledger row (all of them with none):
 * a historical gap to report, never back-filled as charges.
 */
export function historicalGap(
	entries: readonly LedgerEntry[],
	sessionId: string,
	assistantTimestamps: readonly number[],
): number {
	let first = Number.POSITIVE_INFINITY;
	for (const e of entries) {
		if (e.kind !== "reserve" || e.sessionId !== sessionId) continue;
		first = Math.min(first, Date.parse(e.at));
	}
	let gap = 0;
	for (const at of assistantTimestamps) if (at < first) gap++;
	return gap;
}
