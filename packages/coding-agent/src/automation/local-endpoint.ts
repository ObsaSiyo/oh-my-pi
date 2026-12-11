/**
 * Local automation endpoint for an interactive or RPC session.
 *
 * With `automation.localEndpoint` enabled, an interactive host publishes a
 * private IPC endpoint (Unix domain socket on POSIX, named pipe on Windows)
 * under `~/.omp/run/automation-hosts`. A separate local process (`omp
 * automation`) can then read the session's `/loop` and `/schedule` state and
 * control them. Nothing is sent to a relay; the bearer token lives only in the
 * owner-only discovery metadata and host memory.
 *
 * Every request names the session it targets: a host whose session changed
 * answers `stale_session` instead of acting on its successor. Requests that
 * would start future model turns (`loop_start`, `schedule_add`, `queue_prompt`, `goal_set`, `goal_resume`) are approved
 * by the person at the host terminal; the endpoint itself grants nothing.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isEnoent, isFsError } from "@oh-my-pi/pi-utils";
import type { GoalModeState } from "../goals/state";
import type { LoopLimitConfig } from "../modes/loop-limit";
import type { LoopConditionConfig, LoopLimitRuntime } from "../modes/view-model/status-line/loop";
import { MAX_WAIT_MS } from "./observation";

/** Discovery metadata / IPC protocol version. Mixed omp versions fail safely. */
export const AUTOMATION_ENDPOINT_VERSION = 1;

/** Reject request lines beyond this size; prompts are bounded by it too. */
const MAX_REQUEST_BYTES = 64 * 1024;
/** Reject responses beyond this size. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Longest prompt text a status response carries per entry. */
const MAX_STATUS_PROMPT_CHARS = 2_000;
/** Read-only requests answer promptly. */
const DEFAULT_TIMEOUT_MS = 5_000;
/** Requests that wait for confirmation at the host terminal. */
const APPROVAL_TIMEOUT_MS = 150_000;

/** Pending `/schedule` prompt as reported over the endpoint. */
export interface AutomationScheduledPrompt {
	id: number;
	text: string;
	dueAt: number;
}

/** Current `/loop` state; `null` when loop mode is off. */
export interface AutomationLoopState {
	state: "waiting" | "running" | "paused";
	prompt: string | null;
	limit: LoopLimitRuntime | null;
}

export interface AutomationStatus {
	pid: number;
	sessionId: string;
	loop: AutomationLoopState | null;
	scheduled: AutomationScheduledPrompt[];
	/** The session's `/goal`; `null` when none is set. */
	goal: GoalModeState["goal"] | null;
	/** Journal position this snapshot reflects; continue `events` from here. */
	sequence?: number;
	/** Activity read from omp's live sources: turn, tools, subagents, jobs, todos, approvals. */
	observation?: Record<string, unknown>;
}

/** Outcome a host reports for a request it refused or could not carry out. */
export type AutomationErrorCode =
	| "malformed_request"
	| "unsupported_protocol"
	| "authentication_failed"
	| "invalid_operation"
	| "invalid_argument"
	| "stale_session"
	| "busy"
	| "loop_active"
	| "denied"
	| "not_found"
	| "unavailable"
	| "budget_exhausted";

export type AutomationResult<T> = { ok: true; value: T } | { ok: false; error: AutomationErrorCode; message: string };

/** What the interactive host implements; the endpoint only parses, authenticates and routes. */
export interface AutomationHostController {
	/** Id of the session the host currently shows. */
	sessionId(): string;
	status(): AutomationStatus;
	/** Ask the person at the host, then enable a bounded loop repeating `prompt`. */
	startLoop(
		prompt: string,
		limit: LoopLimitConfig,
		condition?: LoopConditionConfig,
	): Promise<AutomationResult<AutomationStatus>>;
	/** Disable loop mode; pending replay stops, a turn already running is not cancelled. */
	stopLoop(): AutomationStatus;
	/** Ask the person at the host, then schedule `prompt` at `when` (`/schedule` time syntax). */
	addSchedule(prompt: string, when: string): Promise<AutomationResult<AutomationScheduledPrompt>>;
	/** Cancel one pending scheduled prompt; false when no pending prompt has that id. */
	cancelSchedule(id: number): boolean;
	/**
	 * Ask the person at the host, then send `prompt` through the session's own queue: a follow-up
	 * while a turn runs, otherwise a new turn. `steer` uses the steering queue instead, delivered
	 * into the running turn at its next tool boundary.
	 */
	queuePrompt(prompt: string, mode?: AutomationQueueMode): Promise<AutomationResult<QueuedPrompt>>;
	/** Remove one queued message by its submitted text; false when no queued message matches. */
	removeQueued(prompt: string, queue: AutomationQueueKind): boolean;
	/** Ask the person at the host, then set (or replace) the `/goal` and start its turns. */
	setGoal(objective: string): Promise<AutomationResult<AutomationStatus>>;
	/** Pause the active `/goal`. */
	pauseGoal(): Promise<AutomationResult<AutomationStatus>>;
	/** Ask the person at the host, then resume the paused `/goal`. */
	resumeGoal(): Promise<AutomationResult<AutomationStatus>>;
	/** Drop the `/goal`, active or paused. */
	clearGoal(): Promise<AutomationResult<AutomationStatus>>;
	/** Observation ops (events, subagents, jobs, todos, cancels, trace, logs); see `observation.ts`. */
	observe?: ObservationOps;
}

/** Where a queued prompt went. `runId` names the run a started prompt opened (see `events`). */
export interface QueuedPrompt {
	admission: "queued" | "started";
	/** Journal sequence at admission; the prompt's run starts after it. */
	afterSequence: number;
	runId?: string;
}

/** One observation op. `session` ops name the `sessionId` they act on, like control ops. */
export interface ObservationOpSpec {
	handler: (args: Record<string, unknown>) => Promise<AutomationResult<unknown>> | AutomationResult<unknown>;
	session?: boolean;
	/** Opens a confirmation dialog at the host; the client waits longer. */
	approval?: boolean;
}

export type ObservationOps = Readonly<Record<string, ObservationOpSpec>>;

export type AutomationQueueKind = "followUp" | "steering";
/** How `queue_prompt` admits a prompt while a turn runs: after it (`followUp`) or into it (`steer`). */
export type AutomationQueueMode = "followUp" | "steer";

export type AutomationRequest =
	| { op: "status"; requestId?: string }
	| {
			op: "loop_start";
			sessionId: string;
			prompt: string;
			iterations?: number;
			durationMs?: number;
			condition?: LoopConditionConfig;
	  }
	| { op: "loop_stop"; sessionId: string }
	| { op: "schedule_add"; sessionId: string; prompt: string; when: string }
	| { op: "schedule_cancel"; sessionId: string; id: number }
	| { op: "queue_prompt"; sessionId: string; prompt: string; mode?: AutomationQueueMode }
	| { op: "queue_remove"; sessionId: string; prompt: string; queue: AutomationQueueKind }
	| { op: "goal_set"; sessionId: string; objective: string }
	| { op: "goal_pause"; sessionId: string }
	| { op: "goal_resume"; sessionId: string }
	| { op: "goal_clear"; sessionId: string }
	| { op: "budget_show"; workflowId?: string }
	| { op: "budget_raise"; sessionId: string; ceiling: number; workflowId?: string }
	| ({ op: string } & Record<string, unknown>);

const SESSION_OPS = new Set([
	"loop_start",
	"loop_stop",
	"schedule_add",
	"schedule_cancel",
	"queue_prompt",
	"queue_remove",
	"goal_set",
	"goal_pause",
	"goal_resume",
	"goal_clear",
]);

/** Ops that open a confirmation dialog at the host; their requests wait longer. */
const APPROVAL_OPS = new Set([
	"loop_start",
	"schedule_add",
	"queue_prompt",
	"goal_set",
	"goal_resume",
	"trace_capture",
	"budget_raise",
]);

/** A repeated `requestId` within this window replays the first answer instead of acting again. */
const REQUEST_ID_TTL_MS = 10 * 60_000;
const MAX_REMEMBERED_REQUESTS = 256;

/**
 * Per-host memory of recent `requestId`s so a client retry never acts twice (spec A12). A key reused for a
 * different request is refused rather than answered with the first request's result.
 */
export class RequestDedupe {
	readonly #entries = new Map<
		string,
		{ at: number; fingerprint: string; result: Promise<AutomationResult<unknown>> }
	>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	run(
		requestId: string,
		fingerprint: string,
		act: () => Promise<AutomationResult<unknown>>,
	): Promise<AutomationResult<unknown>> {
		const now = this.#now();
		for (const [id, entry] of this.#entries) {
			if (now - entry.at <= REQUEST_ID_TTL_MS && this.#entries.size <= MAX_REMEMBERED_REQUESTS) break;
			this.#entries.delete(id);
		}
		const seen = this.#entries.get(requestId);
		if (seen) {
			return seen.fingerprint === fingerprint
				? seen.result
				: Promise.resolve(fail("invalid_argument", "requestId was already used for a different request"));
		}
		const result = act();
		const entry = { at: now, fingerprint, result };
		this.#entries.set(requestId, entry);
		// A refusal acted on nothing: release the key so a retry acts. `unavailable` may wrap a host error
		// thrown mid-action, and a rejection is an unknown outcome; both stay cached.
		result.then(
			outcome => {
				if (!outcome.ok && outcome.error !== "unavailable" && this.#entries.get(requestId) === entry) {
					this.#entries.delete(requestId);
				}
			},
			() => {},
		);
		return result;
	}
}

/** Key-order-independent identity of a request, excluding transport fields. */
function requestFingerprint(request: Record<string, unknown>): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (typeof value !== "object" || value === null) return value;
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map(key => [key, canonical(record[key])]),
		);
	};
	const { v: _v, token: _token, requestId: _requestId, ...rest } = request;
	return JSON.stringify(canonical(rest));
}

interface DiscoveryMetadata {
	version: number;
	pid: number;
	endpoint: string;
	createdAt: number;
	token: string;
}

/** Handle returned by {@link publishAutomationEndpoint}; closing withdraws the endpoint. */
export interface AutomationEndpointPublication {
	readonly endpoint: string;
	close(): Promise<void>;
}

export interface AutomationEndpointOptions {
	/** Override the discovery metadata directory (tests). */
	dir?: string;
}

/** Discovery metadata directory, shared across profiles like the Collab registry's. */
export function automationHostsRuntimeDir(): string {
	return path.join(getBaseConfigRoot(), "run", "automation-hosts");
}

function fail(error: AutomationErrorCode, message: string): AutomationResult<never> {
	return { ok: false, error, message };
}

function tokenMatches(expected: string, presented: unknown): boolean {
	if (typeof presented !== "string") return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(presented, "utf8");
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Exactly one positive bound: an iteration count or a duration. Never an unbounded loop. */
function parseLoopLimit(iterations: unknown, durationMs: unknown): LoopLimitConfig | undefined {
	const hasIterations = iterations !== undefined;
	const hasDuration = durationMs !== undefined;
	if (hasIterations === hasDuration) return undefined;
	if (hasIterations) {
		return Number.isSafeInteger(iterations) && (iterations as number) > 0
			? { kind: "iterations", iterations: iterations as number }
			: undefined;
	}
	return Number.isSafeInteger(durationMs) && (durationMs as number) > 0
		? { kind: "duration", durationMs: durationMs as number }
		: undefined;
}

/** `undefined` when absent; `null` when present but malformed. */
function parseLoopCondition(value: unknown): LoopConditionConfig | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null) return null;
	const { command, until } = value as Record<string, unknown>;
	if (!nonEmptyString(command) || typeof until !== "boolean") return null;
	return { command: command.trim(), until };
}

function boundStatus(status: AutomationStatus): AutomationStatus {
	const clip = (text: string) =>
		text.length > MAX_STATUS_PROMPT_CHARS ? `${text.slice(0, MAX_STATUS_PROMPT_CHARS)}…` : text;
	return {
		...status,
		loop: status.loop
			? { ...status.loop, prompt: status.loop.prompt === null ? null : clip(status.loop.prompt) }
			: null,
		scheduled: status.scheduled.map(prompt => ({ ...prompt, text: clip(prompt.text) })),
	};
}

/** A connected follow/wait client or capture owner, as the CLI described itself. */
export interface AutomationClient {
	pid: number;
	command: string;
	op: string;
	since: number;
	lastSeen: number;
}

/** Clients seen within this window count as connected (a long poll re-requests within its wait). */
const CLIENT_WINDOW_MS = MAX_WAIT_MS + 5_000;
const MAX_CLIENTS = 32;

/** Per-host memory of the clients that identified themselves (`client: { pid, argv }`). */
export class ClientRegistry {
	readonly #clients = new Map<string, AutomationClient>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Record a request's `client` field; malformed ones are ignored. */
	touch(client: unknown, op: string): void {
		if (typeof client !== "object" || client === null) return;
		const { pid, argv } = client as { pid?: unknown; argv?: unknown };
		if (!Number.isSafeInteger(pid) || !Array.isArray(argv)) return;
		const command = argv
			.filter((a): a is string => typeof a === "string")
			.join(" ")
			.slice(0, 200);
		const key = `${String(pid)}:${op}`;
		const now = this.#now();
		const known = this.#clients.get(key);
		if (!known && this.#clients.size >= MAX_CLIENTS) return;
		this.#clients.set(key, { pid: pid as number, command, op, since: known?.since ?? now, lastSeen: now });
	}

	/** Connected clients, oldest first. */
	list(): AutomationClient[] {
		const now = this.#now();
		for (const [key, c] of this.#clients) if (now - c.lastSeen > CLIENT_WINDOW_MS) this.#clients.delete(key);
		return [...this.#clients.values()].toSorted((a, b) => a.since - b.since);
	}
}

/** Route one authenticated request; exported for tests of the routing contract. */
export async function handleAutomationRequest(
	controller: AutomationHostController,
	request: Record<string, unknown>,
	dedupe?: RequestDedupe,
	clients?: ClientRegistry,
): Promise<AutomationResult<unknown>> {
	const { op } = request;
	if (typeof op === "string" && request.client !== undefined) clients?.touch(request.client, op);
	if (op === "clients") return { ok: true, value: { clients: clients?.list() ?? [] } };
	if (op === "status") return { ok: true, value: boundStatus(controller.status()) };
	if (typeof op !== "string") return fail("invalid_operation", `Unknown operation: ${String(op)}`);
	const observed = SESSION_OPS.has(op) ? undefined : controller.observe?.[op];
	if (!SESSION_OPS.has(op) && !observed) return fail("invalid_operation", `Unknown operation: ${op}`);
	if (observed && !observed.session) return observed.handler(request);
	if (!nonEmptyString(request.sessionId)) return fail("invalid_argument", "sessionId is required");
	if (request.sessionId !== controller.sessionId()) {
		return fail("stale_session", "The host no longer shows that session; read status again");
	}
	const { requestId } = request;
	if (requestId !== undefined && !nonEmptyString(requestId)) {
		return fail("invalid_argument", "requestId must be a non-empty string");
	}
	const act = (): Promise<AutomationResult<unknown>> =>
		observed ? Promise.resolve(observed.handler(request)) : routeControlOp(controller, op, request);
	return requestId && dedupe ? dedupe.run(requestId, requestFingerprint(request), act) : act();
}

async function routeControlOp(
	controller: AutomationHostController,
	op: string,
	request: Record<string, unknown>,
): Promise<AutomationResult<unknown>> {
	switch (op) {
		case "loop_start": {
			if (!nonEmptyString(request.prompt)) return fail("invalid_argument", "prompt must be a non-empty string");
			const limit = parseLoopLimit(request.iterations, request.durationMs);
			if (!limit) {
				return fail(
					"invalid_argument",
					"Give exactly one bound: a positive integer iterations or a positive integer durationMs",
				);
			}
			const condition = parseLoopCondition(request.condition);
			if (condition === null) {
				return fail("invalid_argument", "condition must be { command: non-empty string, until: boolean }");
			}
			return controller.startLoop(request.prompt.trim(), limit, condition);
		}
		case "loop_stop":
			return { ok: true, value: boundStatus(controller.stopLoop()) };
		case "schedule_add": {
			if (!nonEmptyString(request.prompt)) return fail("invalid_argument", "prompt must be a non-empty string");
			if (!nonEmptyString(request.when)) return fail("invalid_argument", "when must be a non-empty string");
			return controller.addSchedule(request.prompt.trim(), request.when.trim());
		}
		case "schedule_cancel": {
			const { id } = request;
			if (!Number.isSafeInteger(id) || (id as number) <= 0) {
				return fail("invalid_argument", "id must be a positive integer");
			}
			return controller.cancelSchedule(id as number)
				? { ok: true, value: { cancelled: id } }
				: fail("not_found", `No pending scheduled prompt #${String(id)}`);
		}
		case "queue_prompt":
			if (!nonEmptyString(request.prompt)) return fail("invalid_argument", "prompt must be a non-empty string");
			if (request.mode !== undefined && request.mode !== "followUp" && request.mode !== "steer")
				return fail("invalid_argument", 'mode must be "followUp" or "steer"');
			return controller.queuePrompt(request.prompt.trim(), request.mode ?? "followUp");
		case "queue_remove": {
			if (!nonEmptyString(request.prompt)) return fail("invalid_argument", "prompt must be a non-empty string");
			const queue = request.queue ?? "followUp";
			if (queue !== "followUp" && queue !== "steering") {
				return fail("invalid_argument", 'queue must be "followUp" or "steering"');
			}
			return controller.removeQueued(request.prompt.trim(), queue)
				? { ok: true, value: { removed: true, queue } }
				: fail("not_found", `No queued ${queue} message with that text`);
		}
		case "goal_set":
			if (!nonEmptyString(request.objective)) {
				return fail("invalid_argument", "objective must be a non-empty string");
			}
			return controller.setGoal(request.objective.trim());
		case "goal_pause":
			return controller.pauseGoal();
		case "goal_resume":
			return controller.resumeGoal();
		case "goal_clear":
			return controller.clearGoal();
	}
	return fail("invalid_operation", `Unknown operation: ${op}`);
}

async function ensurePrivateDir(dir: string): Promise<void> {
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const stat = await fs.promises.lstat(dir);
	if (stat.isSymbolicLink() || !stat.isDirectory())
		throw new Error(`automation host directory is not a directory: ${dir}`);
	if (process.platform === "win32") return;
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) throw new Error(`automation host directory is not owned by you: ${dir}`);
	if ((stat.mode & 0o077) !== 0) await fs.promises.chmod(dir, 0o700);
}

function endpointFiles(endpoint: string): string[] {
	return process.platform === "win32" ? [] : [endpoint, `${endpoint}.bind.lock`];
}

function removeFilesSync(files: string[]): void {
	for (const file of files) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// Best-effort; a stale entry is pruned by the next client lookup.
		}
	}
}

/**
 * Publish this process's automation endpoint. Call `close()` on every teardown
 * path; a process exit hook removes the on-disk state for normal shutdown.
 */
export async function publishAutomationEndpoint(
	controller: AutomationHostController,
	options?: AutomationEndpointOptions,
): Promise<AutomationEndpointPublication> {
	const dir = options?.dir ?? automationHostsRuntimeDir();
	await ensurePrivateDir(dir);
	const entryId = crypto.randomBytes(8).toString("hex");
	const token = crypto.randomBytes(32).toString("hex");
	const endpoint = ipcEndpoint(dir, entryId);
	const metaPath = path.join(dir, `${entryId}.json`);

	const liveConnections = new Set<IpcConnection>();
	const dedupe = new RequestDedupe();
	const clients = new ClientRegistry();
	const server = await IpcServer.listen(
		endpoint,
		{ framing: "lines", maxFrameBytes: MAX_REQUEST_BYTES },
		connection => {
			liveConnections.add(connection);
			let handled = false;
			const respond = (payload: object): void => {
				connection.send(JSON.stringify({ v: AUTOMATION_ENDPOINT_VERSION, ...payload }));
				connection.end();
			};
			connection.start(
				line => {
					if (handled) return;
					handled = true;
					let request: unknown;
					try {
						request = JSON.parse(line.trim());
					} catch {
						respond(fail("malformed_request", "Request is not JSON"));
						return;
					}
					if (typeof request !== "object" || request === null || Array.isArray(request)) {
						respond(fail("malformed_request", "Request must be a JSON object"));
						return;
					}
					const record = request as Record<string, unknown>;
					if (record.v !== AUTOMATION_ENDPOINT_VERSION) {
						respond(fail("unsupported_protocol", "Unsupported automation protocol version"));
						return;
					}
					if (!tokenMatches(token, record.token)) {
						respond(fail("authentication_failed", "Authentication failed"));
						return;
					}
					handleAutomationRequest(controller, record, dedupe, clients).then(respond, (error: unknown) =>
						respond(fail("unavailable", error instanceof Error ? error.message : String(error))),
					);
				},
				() => liveConnections.delete(connection),
			);
		},
	);
	try {
		const meta: DiscoveryMetadata = {
			version: AUTOMATION_ENDPOINT_VERSION,
			pid: process.pid,
			endpoint,
			createdAt: Date.now(),
			token,
		};
		const tmpPath = `${metaPath}.tmp`;
		const handle = await fs.promises.open(tmpPath, "wx", 0o600);
		try {
			try {
				await handle.writeFile(JSON.stringify(meta), "utf8");
			} finally {
				await handle.close();
			}
			await fs.promises.rename(tmpPath, metaPath);
		} catch (err) {
			fs.rmSync(tmpPath, { force: true });
			throw err;
		}
	} catch (err) {
		await server.close();
		removeFilesSync(endpointFiles(endpoint));
		throw err;
	}

	const removeArtifactsOnExit = (): void => removeFilesSync([metaPath, ...endpointFiles(endpoint)]);
	process.once("exit", removeArtifactsOnExit);
	let closed = false;
	return {
		endpoint,
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			process.off("exit", removeArtifactsOnExit);
			for (const connection of liveConnections) connection.destroy();
			removeFilesSync([metaPath]);
			await server.close();
			removeFilesSync(endpointFiles(endpoint));
		},
	};
}

function readMetadata(file: string): DiscoveryMetadata | null {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
	if (typeof raw !== "object" || raw === null) return null;
	const meta = raw as Record<string, unknown>;
	return meta.version === AUTOMATION_ENDPOINT_VERSION &&
		Number.isSafeInteger(meta.pid) &&
		nonEmptyString(meta.endpoint) &&
		nonEmptyString(meta.token) &&
		typeof meta.createdAt === "number"
		? (meta as unknown as DiscoveryMetadata)
		: null;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Live published hosts; entries whose process is gone are pruned. */
export function listAutomationHosts(options?: AutomationEndpointOptions): DiscoveryMetadata[] {
	const dir = options?.dir ?? automationHostsRuntimeDir();
	let names: string[];
	try {
		const stat = fs.lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory())
			throw new Error(`automation host directory is not a directory: ${dir}`);
		names = fs.readdirSync(dir).filter(name => name.endsWith(".json"));
	} catch (err) {
		if (isFsError(err) && isEnoent(err)) return [];
		throw err;
	}
	const hosts: DiscoveryMetadata[] = [];
	for (const name of names) {
		const meta = readMetadata(path.join(dir, name));
		if (meta && pidAlive(meta.pid)) hosts.push(meta);
		else if (meta) {
			// The host died without its exit hook (e.g. SIGKILL/SIGHUP): drop its socket too, never outside `dir`.
			const socketFiles = path.dirname(meta.endpoint) === dir ? endpointFiles(meta.endpoint) : [];
			removeFilesSync([path.join(dir, name), ...socketFiles]);
		}
	}
	return hosts.sort((a, b) => a.createdAt - b.createdAt || a.pid - b.pid);
}

/**
 * Send one request to the published host (or the one with `pid` when several
 * are live). Rejects without a host, or with an ambiguous one; resolves with
 * the host's structured result otherwise.
 */
export async function requestAutomation(
	request: AutomationRequest,
	options?: AutomationEndpointOptions & { pid?: number },
): Promise<AutomationResult<unknown>> {
	const hosts = listAutomationHosts(options).filter(host => options?.pid === undefined || host.pid === options.pid);
	if (hosts.length === 0) {
		throw new Error(
			options?.pid === undefined
				? "No interactive omp session publishes an automation endpoint (enable automation.localEndpoint)"
				: `No automation endpoint for pid ${options.pid}`,
		);
	}
	if (hosts.length > 1) {
		throw new Error(`Several automation endpoints are live; pass --pid (${hosts.map(host => host.pid).join(", ")})`);
	}
	const host = hosts[0]!;
	// The host drops an oversized line without answering; refuse it here so the outcome is definite.
	const frame = JSON.stringify({ v: AUTOMATION_ENDPOINT_VERSION, token: host.token, ...request });
	if (Buffer.byteLength(frame, "utf8") > MAX_REQUEST_BYTES) {
		return fail("invalid_argument", `Request exceeds ${MAX_REQUEST_BYTES / 1024} KiB; nothing was sent`);
	}
	// A long-poll holds the connection for its wait; approvals for the confirmation window.
	const waitMs = request.op === "events" && typeof request.waitMs === "number" ? request.waitMs : 0;
	const timeoutMs = APPROVAL_OPS.has(request.op)
		? APPROVAL_TIMEOUT_MS
		: DEFAULT_TIMEOUT_MS + Math.min(Math.max(waitMs, 0), MAX_WAIT_MS);
	const connection = await IpcConnection.connect(host.endpoint, {
		framing: "lines",
		timeoutMs,
		maxFrameBytes: MAX_RESPONSE_BYTES,
	});
	const { promise, resolve, reject } = Promise.withResolvers<AutomationResult<unknown>>();
	const timer = setTimeout(() => {
		connection.destroy();
		reject(new Error(`Automation endpoint did not answer within ${timeoutMs / 1000}s; the outcome is unknown`));
	}, timeoutMs);
	connection.start(
		line => {
			clearTimeout(timer);
			try {
				const response = JSON.parse(line) as AutomationResult<unknown> & { v?: unknown };
				const { v: _version, ...result } = response;
				resolve(result as AutomationResult<unknown>);
			} catch {
				reject(new Error("Automation endpoint sent a malformed response"));
			}
			connection.end();
		},
		() => {
			clearTimeout(timer);
			reject(new Error("Automation endpoint closed without answering; the outcome is unknown"));
		},
	);
	connection.send(frame);
	return promise;
}
