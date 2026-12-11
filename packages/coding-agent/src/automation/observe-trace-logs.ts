/**
 * Request traces and omp's log tail for the automation endpoint.
 *
 * Traces come from the session's {@link RequestMonitor} (the same source as the TUI connection
 * line and `/debug request`); it holds the live and the latest request only, and subagents run
 * their own monitors that the host session cannot reach. Logs are read from the tail of the
 * current rotating log file. Capture records what a trace observes (summaries and response
 * headers); omp has no hook that exposes request or response bodies.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { RequestMonitor, type RequestBody, type RequestTrace } from "../session/request-trace";
import type { AutomationResult } from "./local-endpoint";
import { automationJournalDir, bounded } from "./observation";
import type { ObservationContext, ObservationModule } from "./observe-context";
import { ownedSubagents } from "./observe-subagents";
import { redactPayload } from "./redact";

const DEFAULT_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
/** Smallest cap: always room for the `capture_start` and `capture_end` records. */
const MIN_CAPTURE_BYTES = 4 * 1024;
const MAX_LOG_LINES = 500;
const DEFAULT_LOG_LINES = 100;
const MAX_LOG_LINE = 2000;
/** Bytes read from the end of the log file per `logs` call. */
const LOG_TAIL_BYTES = 512 * 1024;
const MAX_TRACE_RETRIES = 20;
/** Longest request payload or response frame one capture record keeps. */
const MAX_BODY_CHARS = 64 * 1024;
const LEVEL_RANK: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };
/** Room kept for the longest `capture_end` record, so the file with it stays within the cap. */
const CAPTURE_END_RESERVE = Buffer.byteLength(
	`${JSON.stringify({ type: "capture_end", at: Number.MAX_SAFE_INTEGER, reason: "session_shutdown" satisfies CaptureEndReason })}\n`,
);

export interface TraceLogsOptions {
	/** Current log file (tests); defaults to the logger's. */
	logFile?: () => string | undefined;
	/** Capture directory (tests); defaults to the journal dir. */
	captureDir?: string;
}

type CaptureEndReason = "user" | "size_limit" | "session_shutdown" | "session_switched";

interface Capture {
	file: string;
	fd: number;
	bytes: number;
	maxBytes: number;
	unsubscribe: () => void;
}

function invalid(message: string): AutomationResult<never> {
	return { ok: false, error: "invalid_argument", message };
}

/** A subagent's own request monitor; in-process subagents have one, a worker on another thread does not. */
function liveMonitor(handle: AgentSessionHandle | null | undefined): RequestMonitor | undefined {
	return handle && "requests" in handle && handle.requests instanceof RequestMonitor ? handle.requests : undefined;
}

function summarize(trace: RequestTrace, includeHeaders: boolean): Record<string, unknown> {
	const response = trace.response;
	return redactPayload({
		id: trace.id,
		provider: trace.provider,
		model: trace.model,
		host: trace.host,
		startedAt: trace.startedAt,
		endedAt: trace.endedAt,
		retries: trace.retries.slice(-MAX_TRACE_RETRIES),
		retryCount: trace.retries.length,
		retriesTruncated: trace.retries.length > MAX_TRACE_RETRIES,
		status: response?.status,
		requestId: response?.requestId,
		transport: response?.transport,
		responseAt: response?.at,
		headers: includeHeaders ? response?.headers : undefined,
		firstFrameAt: trace.firstFrameAt,
		lastFrameAt: trace.lastFrameAt,
		frames: trace.frames,
		chars: trace.chars,
		longestGapMs: trace.longestSilence(),
	});
}

export function createTraceLogsObservation(ctx: ObservationContext, options: TraceLogsOptions = {}): ObservationModule {
	const logFile = options.logFile ?? logger.currentLogFile;
	let capture: Capture | undefined;
	/** Result of the capture that ended on its own (size limit), reported by the next `stop`. */
	let ended: Record<string, unknown> | undefined;
	let captures = 0;

	const stopCapture = (reason: CaptureEndReason): Record<string, unknown> | undefined => {
		const active = capture;
		if (!active) return undefined;
		capture = undefined;
		active.unsubscribe();
		const end = `${JSON.stringify({ type: "capture_end", at: Date.now(), reason })}\n`;
		fs.writeSync(active.fd, end);
		active.bytes += Buffer.byteLength(end);
		fs.closeSync(active.fd);
		const result = { file: active.file, bytes: active.bytes, reason, bodiesIncluded: true };
		ended = reason === "user" ? undefined : result;
		ctx.journal.emit("trace_capture", { state: "stopped", ...result }, undefined, {
			key: "trace_capture",
			state: "closed",
		});
		return result;
	};

	const write = (record: Record<string, unknown>): void => {
		const active = capture;
		if (!active) return;
		const line = `${JSON.stringify(record)}\n`;
		const size = Buffer.byteLength(line);
		if (active.bytes + size + CAPTURE_END_RESERVE > active.maxBytes) {
			stopCapture("size_limit");
			return;
		}
		fs.writeSync(active.fd, line);
		active.bytes += size;
	};

	const follow = (trace: RequestTrace): (() => void) => {
		let responded = false;
		const unsubscribe = trace.subscribe(() => {
			if (!responded && trace.response) {
				responded = true;
				write({ type: "response", at: Date.now(), ...summarize(trace, true) });
			}
			if (trace.endedAt !== undefined) {
				unsubscribe();
				write({ type: "request", at: Date.now(), ...summarize(trace, true) });
			}
		});
		return unsubscribe;
	};

	/** A body record: payloads and frames are redacted and each is cut to {@link MAX_BODY_CHARS}. */
	const writeBody = (body: RequestBody, subagentId: string | undefined): void => {
		const text = body.kind === "request" ? JSON.stringify(redactPayload(body.payload)) : redactPayload(body.data);
		const cut = bounded(text ?? "", MAX_BODY_CHARS);
		write({
			type: "body",
			at: Date.now(),
			traceId: body.traceId,
			...(subagentId ? { subagentId } : {}),
			kind: body.kind,
			...(body.kind === "response_frame" ? { event: body.event } : {}),
			body: cut.text,
			truncated: cut.truncated,
			length: cut.length,
		});
	};

	const startCapture = (maxBytes: number): Record<string, unknown> => {
		const sessionId = ctx.sessionId();
		const dir = options.captureDir ?? automationJournalDir();
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		// One file per capture: a new capture never appends to an earlier one, even within the same millisecond.
		const file = path.join(dir, `${sessionId}.${Date.now()}-${++captures}.trace.jsonl`);
		ended = undefined;
		const fd = fs.openSync(file, "a", 0o600);
		fs.fchmodSync(fd, 0o600);
		const followed = new Set<() => void>();
		const requests = ctx.session().requests;
		const live = requests.live;
		if (live) followed.add(follow(live));
		const off = requests.subscribe(trace => followed.add(follow(trace)));
		followed.add(requests.observeBodies(body => writeBody(body, undefined)));
		// In-process subagents keep their own monitors: attach to each as soon as the registry
		// has its session, before its first request goes out.
		const attached = new Set<string>();
		const attachSubagents = (): void => {
			for (const [subagentId, row] of ownedSubagents(ctx.session())) {
				if (attached.has(subagentId)) continue;
				const monitor = liveMonitor(row.ref?.session);
				if (!monitor) continue;
				attached.add(subagentId);
				followed.add(monitor.observeBodies(body => writeBody(body, subagentId)));
			}
		};
		attachSubagents();
		const offRegistry = AgentRegistry.global().onChange(attachSubagents);
		capture = {
			file,
			fd,
			bytes: 0,
			maxBytes,
			unsubscribe: () => {
				offRegistry();
				off();
				for (const stop of followed) stop();
			},
		};
		write({ type: "capture_start", at: Date.now(), sessionId, maxBytes, bodiesIncluded: true });
		const result = { file, maxBytes, bodiesIncluded: true };
		ctx.journal.emit("trace_capture", { state: "started", ...result }, undefined, {
			key: "trace_capture",
			state: "open",
		});
		return result;
	};

	return {
		ops: {
			trace: {
				handler: args => {
					const limit = args.limit === undefined ? 2 : Number(args.limit);
					if (!Number.isInteger(limit) || limit < 1) return invalid("limit must be a positive integer");
					// Each session keeps its own monitor (live + last request); subagents are read from their live handles.
					const recent = (requests: RequestMonitor): Record<string, unknown>[] =>
						[requests.live, requests.last]
							.filter((trace, index, all): trace is RequestTrace => !!trace && all.indexOf(trace) === index)
							.slice(0, limit)
							.map(trace => summarize(trace, true));
					const requests = ctx.session().requests;
					const subagents: { subagentId: string; live?: number; traces: Record<string, unknown>[] }[] = [];
					let withoutLiveSession = 0;
					for (const [subagentId, row] of ownedSubagents(ctx.session())) {
						const monitor = liveMonitor(row.ref?.session);
						if (!monitor) {
							withoutLiveSession++;
							continue;
						}
						subagents.push({ subagentId, live: monitor.live?.id, traces: recent(monitor) });
					}
					return {
						ok: true,
						value: {
							traces: recent(requests),
							live: requests.live?.id,
							retained: "live_and_last",
							subagents,
							// Finished subagents release their session; their requests are only in their transcripts.
							subagentsWithoutLiveSession: withoutLiveSession,
						},
					};
				},
			},
			trace_capture: {
				session: true,
				handler: async args => {
					if (args.action === "stop") {
						const result = stopCapture("user");
						if (result) return { ok: true, value: result };
						// The capture already ended on its own: report how it ended instead of failing.
						if (ended) return { ok: true, value: { ...ended, alreadyStopped: true } };
						return { ok: false, error: "invalid_operation", message: "no trace capture is running" };
					}
					if (args.action !== "start") return invalid('action must be "start" or "stop"');
					const maxBytes = args.maxBytes === undefined ? DEFAULT_CAPTURE_BYTES : Number(args.maxBytes);
					if (!Number.isInteger(maxBytes) || maxBytes < MIN_CAPTURE_BYTES || maxBytes > MAX_CAPTURE_BYTES) {
						return invalid(`maxBytes must be an integer in ${MIN_CAPTURE_BYTES}..${MAX_CAPTURE_BYTES}`);
					}
					if (capture) return { ok: false, error: "busy", message: "a trace capture is already running" };
					const outcome = await ctx.approve(
						"trace_capture",
						"Capture request traces?",
						"An automation client asks to record this session's requests to disk: request payloads (the full prompt and history), " +
							"streamed responses, and response headers, for this session and its in-process subagents. " +
							"Credentials are redacted, but the file holds your conversation; treat it as sensitive.",
					);
					if (outcome !== "ok") {
						return { ok: false, error: "denied", message: `trace capture not approved (${outcome})` };
					}
					if (capture) return { ok: false, error: "busy", message: "a trace capture is already running" };
					return { ok: true, value: startCapture(maxBytes) };
				},
			},
			logs: {
				handler: async args => {
					const level = args.level === undefined ? "debug" : String(args.level);
					const minRank = LEVEL_RANK[level];
					if (minRank === undefined) return invalid("level must be debug, info, warn or error");
					const since = args.since === undefined ? undefined : Number(args.since);
					if (since !== undefined && !Number.isFinite(since)) return invalid("since must be epoch ms");
					const limit = args.limit === undefined ? DEFAULT_LOG_LINES : Number(args.limit);
					if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_LINES) {
						return invalid(`limit must be an integer in 1..${MAX_LOG_LINES}`);
					}
					const file = logFile();
					const base = { rotation: "daily_and_size", correlated: true, correlatedBy: ["pid", "sessionId"] };
					if (!file) return { ok: true, value: { ...base, file: null, lines: [], truncated: false } };
					let text: string;
					let partial: boolean;
					try {
						const handle = await fs.promises.open(file, "r");
						try {
							const { size } = await handle.stat();
							const start = Math.max(0, size - LOG_TAIL_BYTES);
							const buffer = Buffer.alloc(size - start);
							await handle.read(buffer, 0, buffer.length, start);
							text = buffer.toString("utf8");
							partial = start > 0;
						} finally {
							await handle.close();
						}
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") {
							return { ok: true, value: { ...base, file, lines: [], truncated: false } };
						}
						throw error;
					}
					const raw = text.split("\n");
					if (partial) raw.shift();
					const sessionId = ctx.sessionId();
					const lines: unknown[] = [];
					let more = false;
					for (let i = raw.length - 1; i >= 0; i--) {
						if (!raw[i]) continue;
						let entry: Record<string, unknown>;
						try {
							entry = JSON.parse(raw[i]);
						} catch {
							continue;
						}
						if (entry.pid !== process.pid) continue;
						if (entry.sessionId !== undefined && entry.sessionId !== sessionId) continue;
						if ((LEVEL_RANK[String(entry.level)] ?? 0) < minRank) continue;
						const at = Date.parse(String(entry.timestamp));
						if (since !== undefined && !(at >= since)) break;
						if (lines.length === limit) {
							more = true;
							break;
						}
						const line = bounded(JSON.stringify(redactPayload(entry)), MAX_LOG_LINE);
						lines.push({ at, level: entry.level, ...line });
					}
					lines.reverse();
					return { ok: true, value: { ...base, file, lines, truncated: more || partial } };
				},
			},
		},
		status: () => ({
			traceCapture: capture ? { file: capture.file, bytes: capture.bytes, maxBytes: capture.maxBytes } : null,
		}),
		attach: () => {
			// A capture records one session into its file: the next session's requests do not belong there.
			const offSwitch = ctx.journal.onSessionSwitch(() => void stopCapture("session_switched"));
			return () => {
				offSwitch();
				stopCapture("session_shutdown");
			};
		},
	};
}
