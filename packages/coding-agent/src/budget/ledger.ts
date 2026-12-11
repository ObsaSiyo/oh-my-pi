import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { budgetsDir } from "./envelope-store";
import { isOperationChannel, type OperationChannel } from "./operation";
import type { KnownPriceIdentity } from "./price-identity";
import type { TokenReport } from "./token-awareness";

/** `estimate` is the legacy label of rows written before price identity; it still parses as an estimate. */
export type Provenance = "provider-measured" | "catalog-estimate" | "estimate" | "unknown";

/** Attribution of an operation; absent on rows written before operation tagging. */
export interface LedgerAttribution {
	sessionId?: string;
	parentOperationId?: string;
	channel?: OperationChannel;
}

export type LedgerEntry =
	| ({ kind: "reserve"; operationId: string; amount: number; at: string; revision: number } & LedgerAttribution)
	| ({
			kind: "settle";
			operationId: string;
			amount: number;
			provenance: Provenance;
			at: string;
			overrun: number;
			/** Rates that priced the amount; absent on legacy rows. Never re-priced on read. */
			price?: KnownPriceIdentity | "unknown";
			/** Settled from an aborted or failed stream's reported usage. */
			partial?: true;
			/** Provider-reported tokens; absent when the provider reported none (unknown, not zero). */
			tokens?: TokenReport;
	  } & LedgerAttribution)
	| { kind: "release"; operationId: string; at: string };

export interface LedgerBalance {
	ceiling: number;
	reserved: number;
	measured: number;
	estimated: number;
	unknownOps: number;
	/** Settlements from aborted or failed streams. */
	partialOps: number;
	overrun: number;
	remaining: number;
	openOperations: string[];
}

function isEntry(value: unknown): value is LedgerEntry {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (typeof v.operationId !== "string" || typeof v.at !== "string") return false;
	if (v.kind === "release") return true;
	if (v.channel !== undefined && !isOperationChannel(v.channel)) return false;
	if (v.sessionId !== undefined && typeof v.sessionId !== "string") return false;
	if (v.parentOperationId !== undefined && typeof v.parentOperationId !== "string") return false;
	if (typeof v.amount !== "number" || !Number.isFinite(v.amount)) return false;
	if (v.kind === "reserve") return typeof v.revision === "number";
	return (
		v.kind === "settle" &&
		typeof v.overrun === "number" &&
		(v.provenance === "provider-measured" ||
			v.provenance === "catalog-estimate" ||
			v.provenance === "estimate" ||
			v.provenance === "unknown")
	);
}

/**
 * Append-only reservation ledger for one workflow, or (in `<config root>/costs`) for one root
 * session with no workflow link. The file is the single source of truth:
 * every instance on the same workflowId (restart, replay, branch) reads the same balance.
 */
export class BudgetLedger {
	readonly #file: string;
	readonly #dir: string;

	constructor(workflowId: string, dir: string = budgetsDir()) {
		if (!/^[A-Za-z0-9._-]+$/.test(workflowId) || workflowId === "." || workflowId === "..") {
			throw new Error(`Invalid workflowId: ${workflowId}`);
		}
		this.#dir = dir;
		this.#file = path.join(dir, `${workflowId}.ledger.jsonl`);
	}

	async append(entry: LedgerEntry): Promise<void> {
		if (entry.kind !== "reserve") {
			const entries = await this.entries();
			const reserved = entries.some(e => e.kind === "reserve" && e.operationId === entry.operationId);
			const closed = entries.some(e => e.kind !== "reserve" && e.operationId === entry.operationId);
			if (!reserved) throw new Error(`No reservation for operation ${entry.operationId}`);
			if (closed) throw new Error(`Operation ${entry.operationId} already settled or released`);
		}
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		await fs.appendFile(this.#file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	}

	async entries(): Promise<LedgerEntry[]> {
		let text: string;
		try {
			text = await Bun.file(this.#file).text();
		} catch (err) {
			if (isEnoent(err)) return [];
			throw err;
		}
		const out: LedgerEntry[] = [];
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const parsed: unknown = JSON.parse(line);
				if (isEntry(parsed)) out.push(parsed);
			} catch {
				// torn trailing line from a crash: skip
			}
		}
		return out;
	}

	async balance(ceiling: number): Promise<LedgerBalance> {
		const open = new Map<string, number>();
		let measured = 0;
		let estimated = 0;
		let unknownOps = 0;
		let partialOps = 0;
		let overrun = 0;
		for (const e of await this.entries()) {
			if (e.kind === "reserve") {
				open.set(e.operationId, e.amount);
				continue;
			}
			open.delete(e.operationId);
			if (e.kind === "release") continue;
			if (e.partial) partialOps++;
			overrun += e.overrun;
			if (e.provenance === "provider-measured") measured += e.amount;
			else if (e.provenance === "estimate" || e.provenance === "catalog-estimate") estimated += e.amount;
			else unknownOps++;
		}
		let reserved = 0;
		for (const amount of open.values()) reserved += amount;
		return {
			ceiling,
			reserved,
			measured,
			estimated,
			unknownOps,
			partialOps,
			overrun,
			remaining: ceiling - reserved - measured - estimated,
			openOperations: [...open.keys()],
		};
	}

	/** Operations a prior process left open. They stay reserved; callers report them as interrupted. */
	async reconcileInterrupted(): Promise<string[]> {
		return (await this.balance(0)).openOperations;
	}

	/** Reserved amount of an operation, for computing settle overrun. */
	async reservedAmount(operationId: string): Promise<number | undefined> {
		for (const e of await this.entries()) {
			if (e.kind === "reserve" && e.operationId === operationId) return e.amount;
		}
		return undefined;
	}
}
