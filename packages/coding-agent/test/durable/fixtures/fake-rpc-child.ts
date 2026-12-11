/**
 * Fake `omp --mode rpc` child for supervisor tests: no model. Mode comes from FAKE_RPC_MODE.
 * - ok: answers `prompt`, emits `agent_end`.
 * - crash: answers `prompt`, then exits 3 mid-run.
 * - confirm: asks an `extension_ui_request` confirm, then ends with the answer in `agent_end`.
 * - gated: answers `prompt`, ends only after a `test_release` line.
 * Every received line is appended to FAKE_RPC_LOG; args go first as `{"argv": [...]}`.
 */
import * as fs from "node:fs";

const mode = process.env.FAKE_RPC_MODE ?? "ok";
const log = process.env.FAKE_RPC_LOG;
const record = (value: unknown) => log && fs.appendFileSync(log, `${JSON.stringify(value)}\n`);
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
record({ argv: process.argv.slice(2), cwd: process.cwd(), botId: process.env.OMP_BOT_ID });

let pendingPrompt: string | undefined;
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
		if (msg.type === "prompt") {
			emit({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
			pendingPrompt = msg.id;
			if (mode === "ok") emit({ type: "agent_end", messages: [] });
			else if (mode === "crash") process.exit(3);
			else if (mode === "confirm")
				emit({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Push?", message: "git push" });
		} else if (msg.type === "extension_ui_response") {
			emit({ type: "agent_end", messages: [], confirmed: msg.confirmed });
		} else if (msg.type === "test_release" && pendingPrompt) {
			emit({ type: "agent_end", messages: [] });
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
