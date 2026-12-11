import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getConfigRootDir, isEnoent, logger } from "@oh-my-pi/pi-utils";

export type BudgetScope = "session" | "workflow" | "child-group";
export type BudgetUnit = "usd" | "tokens";
export type EnvelopeStatus = "active" | "exhausted" | "closed";
/** `frugal` (the default): spend the minimum the task needs; `standard`: no such policy. */
export type EnvelopePolicy = "frugal" | "standard";

export interface WorkflowEnvelope {
	workflowId: string;
	owner: string;
	scope: BudgetScope;
	unit: BudgetUnit;
	horizon: { start: string; end?: string };
	ceiling: number;
	revision: number;
	allowedEffects: string[];
	approvedAt: string;
	approvedBy: string;
	status: EnvelopeStatus;
	/** Absent on envelopes that predate it: `frugal`. */
	policy?: EnvelopePolicy;
	/** Live model calls allowed per session run; undefined = no limit. */
	maxLiveCalls?: number;
	/** Subagents allowed at once; undefined = no limit. */
	maxSubagents?: number;
}

export type EnvelopeRead =
	| { state: "known"; envelope: WorkflowEnvelope }
	| { state: "unknown"; reason: "unset" | "stale" | "unreadable" };

export type EnvelopePatch = Partial<
	Pick<WorkflowEnvelope, "ceiling" | "status" | "horizon" | "allowedEffects" | "approvedAt" | "approvedBy">
>;

/** Directory holding workflow budget envelopes (~/.omp/budgets). */
export function budgetsDir(): string {
	return path.join(getConfigRootDir(), "budgets");
}

function envelopePath(workflowId: string, dir: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(workflowId) || workflowId === "." || workflowId === "..") {
		throw new Error(`Invalid workflowId: ${workflowId}`);
	}
	return path.join(dir, `${workflowId}.json`);
}

function isEnvelope(value: unknown): value is WorkflowEnvelope {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	const horizon = v.horizon as Record<string, unknown> | undefined;
	return (
		typeof v.workflowId === "string" &&
		typeof v.owner === "string" &&
		(v.scope === "session" || v.scope === "workflow" || v.scope === "child-group") &&
		(v.unit === "usd" || v.unit === "tokens") &&
		!!horizon &&
		typeof horizon === "object" &&
		typeof horizon.start === "string" &&
		(horizon.end === undefined || typeof horizon.end === "string") &&
		typeof v.ceiling === "number" &&
		Number.isFinite(v.ceiling) &&
		typeof v.revision === "number" &&
		Array.isArray(v.allowedEffects) &&
		v.allowedEffects.every(e => typeof e === "string") &&
		typeof v.approvedAt === "string" &&
		typeof v.approvedBy === "string" &&
		(v.status === "active" || v.status === "exhausted" || v.status === "closed")
	);
}

async function readRaw(file: string): Promise<WorkflowEnvelope | "unset" | "unreadable"> {
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (err) {
		if (isEnoent(err)) return "unset";
		logger.warn("budget envelope unreadable", { file, error: String(err) });
		return "unreadable";
	}
	try {
		const parsed: unknown = JSON.parse(text);
		return isEnvelope(parsed) ? parsed : "unreadable";
	} catch {
		return "unreadable";
	}
}

export async function readEnvelope(workflowId: string, dir: string = budgetsDir()): Promise<EnvelopeRead> {
	const raw = await readRaw(envelopePath(workflowId, dir));
	if (raw === "unset" || raw === "unreadable") return { state: "unknown", reason: raw };
	if (raw.horizon.end !== undefined) {
		const end = Date.parse(raw.horizon.end);
		if (Number.isNaN(end)) return { state: "unknown", reason: "unreadable" };
		if (end <= Date.now()) return { state: "unknown", reason: "stale" };
	}
	return { state: "known", envelope: raw };
}

export async function writeEnvelope(env: WorkflowEnvelope, dir: string = budgetsDir()): Promise<void> {
	const file = envelopePath(env.workflowId, dir);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700);
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	try {
		await fs.writeFile(tmp, `${JSON.stringify(env, null, 2)}\n`, { mode: 0o600 });
		await fs.chmod(tmp, 0o600);
		await fs.rename(tmp, file);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
}

export async function reviseEnvelope(
	workflowId: string,
	expectedRevision: number,
	patch: EnvelopePatch,
	dir: string = budgetsDir(),
): Promise<WorkflowEnvelope> {
	const current = await readRaw(envelopePath(workflowId, dir));
	if (current === "unset" || current === "unreadable") {
		throw new Error(`Cannot revise budget envelope ${workflowId}: ${current}`);
	}
	if (current.revision !== expectedRevision) {
		throw new Error(
			`Budget envelope ${workflowId} revision mismatch: expected ${expectedRevision}, found ${current.revision}`,
		);
	}
	const next: WorkflowEnvelope = { ...current, ...patch, workflowId, revision: current.revision + 1 };
	await writeEnvelope(next, dir);
	return next;
}
