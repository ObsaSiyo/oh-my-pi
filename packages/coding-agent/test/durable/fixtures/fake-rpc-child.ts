/**
 * Fake `omp --mode rpc` child for supervisor tests: no model. Mode comes from FAKE_RPC_MODE.
 * - ok: runs a queued prompt, emits `agent_end`.
 * - crash: exits 3 mid-run.
 * - confirm: asks an `extension_ui_request` confirm, then ends with the answer in `agent_end`.
 * - gated: ends only after a `test_release` line.
 * - endpoint-confirm: the fake endpoint asks the RPC client to confirm `queue_prompt` first.
 *
 * A fake automation endpoint answers `test_automation {key, req}` lines with
 * `test_automation_result {key, result}` on stdout (the harness's `automation` dep). It is
 * unavailable until `set_automation {enabled:true}`, dedupes `requestId`s, and refuses
 * `queue_prompt` with FAKE_ENDPOINT_ERROR when set.
 * Every received line is appended to FAKE_RPC_LOG; args go first as `{"argv": [...]}`; a prompt
 * the endpoint queued is logged as `{"type":"queued_prompt", requestId, prompt}`.
 * `get_session_stats` answers cumulative usage: FAKE_RPC_STATS `{base, step}` (tokens + cost), the
 * base plus one step per prompt run; zeros when unset.
 */
import * as fs from "node:fs";

const mode = process.env.FAKE_RPC_MODE ?? "ok";
const endpointError = process.env.FAKE_ENDPOINT_ERROR;
const log = process.env.FAKE_RPC_LOG;
const record = (value: unknown) => log && fs.appendFileSync(log, `${JSON.stringify(value)}\n`);
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
record({ argv: process.argv.slice(2), cwd: process.cwd(), botId: process.env.OMP_BOT_ID });

interface FakeUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** Subagent tree spend (`subagentTree`), none counted in the task results. */
	treeCost?: number;
	treeTokens?: number;
}
const zero: FakeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
const statsSpec = JSON.parse(process.env.FAKE_RPC_STATS ?? "{}") as { base?: FakeUsage; step?: FakeUsage };
let runs = 0;
function sessionStats() {
	const base = statsSpec.base ?? zero;
	const step = statsSpec.step ?? zero;
	const at = (k: keyof FakeUsage) => (base[k] ?? 0) + (step[k] ?? 0) * runs;
	const tokens = {
		input: at("input"),
		output: at("output"),
		cacheRead: at("cacheRead"),
		cacheWrite: at("cacheWrite"),
	};
	return {
		tokens: { ...tokens, reasoning: 0, total: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite },
		cost: at("cost"),
		subagentTree: { cost: at("treeCost"), tokens: at("treeTokens") },
	};
}

let enabled = false;
let pendingPrompt: string | undefined;
let autoConfirm: ((confirmed: boolean) => void) | undefined;
const answered = new Map<string, Promise<unknown>>();

function runPrompt(requestId: string, prompt: string): void {
	record({ type: "queued_prompt", requestId, prompt });
	pendingPrompt = requestId;
	runs++;
	if (mode === "ok" || mode === "endpoint-confirm")
		emit({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: `done ${prompt}` }] }],
		});
	else if (mode === "crash") process.exit(3);
	else if (mode === "confirm")
		emit({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Push?", message: "git push" });
}

async function queuePrompt(req: Record<string, unknown>): Promise<unknown> {
	if (endpointError) return { ok: false, error: endpointError, message: `fake ${endpointError}` };
	if (req.sessionId !== "s1") return { ok: false, error: "stale_session", message: "stale" };
	if (mode === "endpoint-confirm") {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		autoConfirm = resolve;
		emit({
			type: "extension_ui_request",
			id: "ui-auto",
			method: "confirm",
			title: "Automation: send prompt?",
			message: `Send this prompt:\n\n${String(req.prompt)}`,
		});
		if (!(await promise)) return { ok: false, error: "denied", message: "denied at the host" };
	}
	runPrompt(String(req.requestId), String(req.prompt));
	return { ok: true, value: { admission: "started", afterSequence: 0 } };
}

async function endpoint(req: Record<string, unknown>): Promise<unknown> {
	if (!enabled) return { ok: false, error: "unavailable", message: "endpoint off" };
	if (req.op === "status") return { ok: true, value: { pid: process.pid, sessionId: "s1" } };
	if (req.op !== "queue_prompt") return { ok: false, error: "invalid_operation", message: String(req.op) };
	const id = typeof req.requestId === "string" ? req.requestId : undefined;
	const prior = id ? answered.get(id) : undefined;
	if (prior) return prior;
	const result = queuePrompt(req);
	if (id) answered.set(id, result);
	return result;
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let nl = buffer.indexOf("\n");
	while (nl >= 0) {
		const line = buffer.slice(0, nl);
		buffer = buffer.slice(nl + 1);
		nl = buffer.indexOf("\n");
		if (!line) continue;
		const msg = JSON.parse(line);
		record(msg);
		if (msg.type === "set_automation") {
			enabled = msg.enabled === true;
			emit({ id: msg.id, type: "response", command: "set_automation", success: true, data: { enabled } });
		} else if (msg.type === "test_automation") {
			void endpoint(msg.req).then(result => emit({ type: "test_automation_result", key: msg.key, result }));
		} else if (msg.type === "extension_ui_response") {
			if (msg.id === "ui-auto" && autoConfirm) {
				const resolve = autoConfirm;
				autoConfirm = undefined;
				resolve(msg.confirmed === true);
			} else emit({ type: "agent_end", messages: [], confirmed: msg.confirmed });
		} else if (msg.type === "test_release" && pendingPrompt) {
			emit({ type: "agent_end", messages: [] });
		} else if (msg.type === "get_session_stats") {
			emit({ id: msg.id, type: "response", command: "get_session_stats", success: true, data: sessionStats() });
		} else if (msg.type === "get_state") {
			emit({
				id: msg.id,
				type: "response",
				command: "get_state",
				success: true,
				data: { sessionFile: "/sessions/s1.jsonl" },
			});
		}
	}
}
process.exit(0);
