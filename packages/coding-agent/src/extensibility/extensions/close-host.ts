/**
 * Host-trusted project closure for extensions (the `ledger_db` close op): a fixed allowlist of
 * checks the owner configured, run by the host and never by the model, and an owner authorization
 * prompt. The prompt is an ordinary extension `confirm` dialog, so it is shown at the host
 * terminal and, in a session with an automation endpoint, recorded as an approval that
 * `omp automation` can decide.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";

export interface CloseCheckResult {
	ok: boolean;
	output: string;
}

/** One check the owner allows a closure to run. */
export interface AllowedCloseCheck {
	id: string;
	argv: string[];
	/** Absolute directory the command runs in. */
	cwd: string;
	timeoutMs?: number;
}

export interface ExtensionCloseHost {
	/** Ids of the owner-configured checks, in run order. */
	checks(): string[];
	/** Runs the allowlisted check `id`; an id outside the allowlist fails without running anything. */
	run(id: string): CloseCheckResult;
	/** Asks the owner to authorize closing; `false` on denial, timeout or no UI. */
	authorize(request: { operationId: string; revision: string; project: string }): Promise<boolean>;
}

const DEFAULT_TIMEOUT_MS = 240_000;
const OUTPUT_LIMIT = 2000;

/** The owner's allowlist file: host configuration outside every project, never a tool parameter. */
export function closeAllowlistFile(): string {
	return path.join(getAgentDir(), "ledger-close-checks.json");
}

function isCheck(value: unknown): value is AllowedCloseCheck {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.id === "string" &&
		/^[A-Za-z0-9._-]+$/.test(v.id) &&
		Array.isArray(v.argv) &&
		v.argv.length > 0 &&
		v.argv.every(a => typeof a === "string") &&
		typeof v.cwd === "string" &&
		path.isAbsolute(v.cwd) &&
		(v.timeoutMs === undefined || (typeof v.timeoutMs === "number" && v.timeoutMs > 0))
	);
}

/** Valid entries of the allowlist file; a missing or malformed file allows nothing. */
export function readCloseAllowlist(file: string = closeAllowlistFile()): AllowedCloseCheck[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? parsed.filter(isCheck) : [];
	} catch {
		return [];
	}
}

export function createCloseHost(options: {
	allowlist?: () => AllowedCloseCheck[];
	confirm: (title: string, message: string) => Promise<boolean>;
}): ExtensionCloseHost {
	const allowlist = options.allowlist ?? (() => readCloseAllowlist());
	return {
		checks: () => allowlist().map(check => check.id),
		run(id) {
			const check = allowlist().find(candidate => candidate.id === id);
			if (!check) return { ok: false, output: `check ${id} is not in the host allowlist` };
			const result = Bun.spawnSync(check.argv, {
				cwd: check.cwd,
				stdout: "pipe",
				stderr: "pipe",
				timeout: check.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			});
			const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim().slice(-OUTPUT_LIMIT);
			return { ok: result.exitCode === 0 && !result.exitedDueToTimeout, output };
		},
		async authorize({ operationId, revision, project }) {
			const ids = allowlist().map(check => check.id);
			if (ids.length === 0) return false;
			try {
				return await options.confirm(
					`Close project ${project}?`,
					`Operation ${operationId} at revision ${revision}. The host will run: ${ids.join(", ")}.`,
				);
			} catch {
				return false;
			}
		},
	};
}
