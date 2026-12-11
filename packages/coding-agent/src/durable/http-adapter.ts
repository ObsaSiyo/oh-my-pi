/**
 * Opt-in local HTTP adapter (D12) for chat relays and web/mobile clients.
 *
 * Disabled by default; the owner enables it explicitly. It binds 127.0.0.1 only. Every request carries a
 * per-device bearer token scoped to bots and ops (tokens are stored hashed, file mode 0600), is rate-limited
 * per token, and every response is redacted. Sends go through the wake queue with a request id; approvals only
 * through the inbox's `decide`, recorded as decided by the token's label.
 */
import * as crypto from "node:crypto";
import * as path from "node:path";
import { redactPayload } from "../automation/redact";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "./store";
import type { StatusRow } from "./surfaces";
import type { BotId, BotRecord, InboxItem, WakeRecord } from "./types";

export const HTTP_OPS = ["list", "status", "send", "inbox", "decide", "webhook"] as const;
export type HttpOp = (typeof HTTP_OPS)[number];
export const LOCAL_HOST = "127.0.0.1";
export const DEFAULT_PORT = 47_831;

export interface AdapterConfig {
	enabled: boolean;
	port: number;
}

export interface TokenRecord {
	label: string;
	/** sha256 hex of the token; the token itself is shown once at creation. */
	hash: string;
	/** Bot ids, or ["*"]. */
	bots: string[];
	ops: HttpOp[];
	createdAt: number;
}

export function adapterConfigFile(botsRoot: string): string {
	return path.join(botsRoot, "http-adapter.json");
}
export function tokensFile(botsRoot: string): string {
	return path.join(botsRoot, "http-tokens.json");
}

async function writePrivate(file: string, value: unknown): Promise<void> {
	await ensurePrivateDir(path.dirname(file));
	await writeJsonAtomic(file, value);
}

export async function readAdapterConfig(botsRoot: string): Promise<AdapterConfig> {
	const raw = (await readJson<Partial<AdapterConfig>>(adapterConfigFile(botsRoot))) ?? {};
	return { enabled: raw.enabled === true, port: typeof raw.port === "number" ? raw.port : DEFAULT_PORT };
}

export async function setAdapterEnabled(botsRoot: string, enabled: boolean, port?: number): Promise<AdapterConfig> {
	const config = { ...(await readAdapterConfig(botsRoot)), enabled, ...(port !== undefined ? { port } : {}) };
	await writePrivate(adapterConfigFile(botsRoot), config);
	return config;
}

function hashToken(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex");
}

export async function listTokens(botsRoot: string): Promise<TokenRecord[]> {
	return (await readJson<TokenRecord[]>(tokensFile(botsRoot))) ?? [];
}

/** Create a scoped token; returns the secret once. */
export async function addToken(
	botsRoot: string,
	input: { label: string; bots: string[]; ops: string[]; now?: number },
): Promise<{ token: string; record: TokenRecord }> {
	if (!/^[A-Za-z0-9._-]{1,40}$/.test(input.label)) throw new Error("Token labels are [A-Za-z0-9._-]{1,40}.");
	if (input.bots.length === 0) throw new Error("A token needs at least one bot (or *).");
	const ops = input.ops.length === 0 ? [] : input.ops;
	for (const op of ops) if (!HTTP_OPS.includes(op as HttpOp)) throw new Error(`Unknown op: ${op}`);
	if (ops.length === 0) throw new Error(`A token needs at least one op: ${HTTP_OPS.join(", ")}.`);
	const tokens = await listTokens(botsRoot);
	if (tokens.some(t => t.label === input.label)) throw new Error(`Token "${input.label}" already exists.`);
	const token = `ompb_${crypto.randomBytes(24).toString("base64url")}`;
	const record: TokenRecord = {
		label: input.label,
		hash: hashToken(token),
		bots: input.bots,
		ops: ops as HttpOp[],
		createdAt: input.now ?? Date.now(),
	};
	await writePrivate(tokensFile(botsRoot), [...tokens, record]);
	return { token, record };
}

export async function removeToken(botsRoot: string, label: string): Promise<boolean> {
	const tokens = await listTokens(botsRoot);
	const kept = tokens.filter(t => t.label !== label);
	if (kept.length === tokens.length) return false;
	await writePrivate(tokensFile(botsRoot), kept);
	return true;
}

export interface AdapterDeps {
	botsRoot: string;
	getBot(idOrName: string): Promise<BotRecord | undefined>;
	listBots(): Promise<BotRecord[]>;
	status(botId: BotId): Promise<StatusRow | undefined>;
	enqueueWake(
		botId: BotId,
		input: { dueAt: number; source: WakeRecord["source"]; prompt: string; requestId?: string },
	): WakeRecord | Promise<WakeRecord>;
	pending(botId?: BotId): Promise<InboxItem[]>;
	decide(id: string, approve: boolean, by: string): Promise<InboxItem>;
	fireWebhook(
		botId: BotId,
		name: string,
		payload: unknown,
		requestId?: string,
	): WakeRecord | undefined | Promise<WakeRecord | undefined>;
	now(): number;
	/** Requests per token per minute. */
	rateLimit?: number;
}

const MAX_BODY = 64 * 1024;

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(redactPayload(body)), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** Build the request handler; testable without a socket. */
export function createAdapterHandler(deps: AdapterDeps): (req: Request) => Promise<Response> {
	const limit = deps.rateLimit ?? 60;
	const windows = new Map<string, { start: number; count: number }>();

	async function authenticate(req: Request): Promise<TokenRecord | Response> {
		const header = req.headers.get("authorization") ?? "";
		const match = /^Bearer (\S+)$/.exec(header);
		if (!match) return json(401, { error: "missing token" });
		const hash = Buffer.from(hashToken(match[1]), "hex");
		const tokens = await listTokens(deps.botsRoot);
		const record = tokens.find(t => crypto.timingSafeEqual(Buffer.from(t.hash, "hex"), hash));
		if (!record) return json(401, { error: "invalid token" });
		const now = deps.now();
		const w = windows.get(record.label);
		if (!w || now - w.start >= 60_000) windows.set(record.label, { start: now, count: 1 });
		else if (++w.count > limit) return json(429, { error: "rate limited" });
		return record;
	}

	const allows = (t: TokenRecord, op: HttpOp, botId?: BotId) =>
		t.ops.includes(op) && (botId === undefined || t.bots.includes("*") || t.bots.includes(botId));

	async function body(req: Request): Promise<Record<string, unknown> | undefined> {
		const text = await req.text();
		if (text.length > MAX_BODY) return undefined;
		if (!text) return {};
		try {
			const v: unknown = JSON.parse(text);
			return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
		} catch {
			return undefined;
		}
	}

	return async req => {
		const auth = await authenticate(req);
		if (auth instanceof Response) return auth;
		const t = auth;
		const parts = new URL(req.url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
		const forbidden = () => json(403, { error: "token not scoped for this bot/op" });

		// GET /bots
		if (req.method === "GET" && parts.length === 1 && parts[0] === "bots") {
			if (!t.ops.includes("list")) return forbidden();
			const bots = (await deps.listBots()).filter(b => allows(t, "list", b.id));
			return json(200, { bots: bots.map(b => ({ id: b.id, name: b.name, state: b.state })) });
		}
		if (parts[0] === "bots" && parts.length === 3) {
			const bot = await deps.getBot(parts[1]);
			const op: HttpOp | undefined =
				req.method === "GET" && parts[2] === "status"
					? "status"
					: req.method === "POST" && parts[2] === "messages"
						? "send"
						: req.method === "GET" && parts[2] === "inbox"
							? "inbox"
							: undefined;
			if (!op) return json(404, { error: "not found" });
			// Scope is checked before existence so tokens cannot probe for bots outside their scope.
			if (!allows(t, op, bot?.id ?? parts[1])) return forbidden();
			if (!bot) return json(404, { error: "unknown bot" });
			if (op === "status") return json(200, await deps.status(bot.id));
			if (op === "inbox") return json(200, { items: await deps.pending(bot.id) });
			const b = await body(req);
			if (!b || typeof b.text !== "string" || !b.text.trim() || typeof b.requestId !== "string" || !b.requestId)
				return json(400, { error: "text and requestId required" });
			const wake = await deps.enqueueWake(bot.id, {
				dueAt: deps.now(),
				source: { kind: "message", ref: `http:${t.label}` },
				prompt: b.text,
				requestId: `http:${t.label}:${b.requestId}`,
			});
			return json(202, { wakeId: wake.id, status: wake.status });
		}
		// POST /inbox/:id  {approve: boolean}
		if (req.method === "POST" && parts[0] === "inbox" && parts.length === 2) {
			if (!t.ops.includes("decide")) return forbidden();
			const item = (await deps.pending()).find(i => i.id === parts[1]);
			if (!item) return json(404, { error: "no pending item" });
			if (!allows(t, "decide", item.botId)) return forbidden();
			const b = await body(req);
			if (!b || typeof b.approve !== "boolean") return json(400, { error: "approve (boolean) required" });
			return json(200, await deps.decide(item.id, b.approve, `token:${t.label}`));
		}
		// POST /hooks/:bot/:name
		if (req.method === "POST" && parts[0] === "hooks" && parts.length === 3) {
			const bot = await deps.getBot(parts[1]);
			if (!allows(t, "webhook", bot?.id ?? parts[1])) return forbidden();
			if (!bot) return json(404, { error: "unknown bot" });
			const b = await body(req);
			if (!b) return json(400, { error: "JSON object body required" });
			const requestId = req.headers.get("x-request-id") ?? undefined;
			const wake = await deps.fireWebhook(
				bot.id,
				parts[2],
				b,
				requestId ? `http:${t.label}:${requestId}` : undefined,
			);
			if (!wake) return json(404, { error: "no enabled webhook routine" });
			return json(202, { wakeId: wake.id });
		}
		return json(404, { error: "not found" });
	};
}

/** Start the adapter on 127.0.0.1; refuses unless the owner enabled it. */
export async function startHttpAdapter(deps: AdapterDeps, opts: { port?: number } = {}) {
	const config = await readAdapterConfig(deps.botsRoot);
	if (!config.enabled)
		throw new Error("The HTTP adapter is disabled. Enable it with `omp automation adapter-enable`.");
	const handler = createAdapterHandler(deps);
	return Bun.serve({ hostname: LOCAL_HOST, port: opts.port ?? config.port, fetch: handler });
}
