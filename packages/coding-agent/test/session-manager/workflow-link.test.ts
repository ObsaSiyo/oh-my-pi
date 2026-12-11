import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

describe("SessionManager workflow_link", () => {
	let testAgentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		testAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-workflow-link-"));
		setAgentDir(testAgentDir);
		cwd = path.join(testAgentDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		fs.rmSync(testAgentDir, { recursive: true, force: true });
	});

	it("survives reopening the session file and stays out of LLM context", async () => {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: "work", timestamp: 1 });
		session.linkWorkflow("wf-1");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();

		const reopened = await SessionManager.open(file);
		try {
			expect(reopened.getWorkflowId()).toBe("wf-1");
			const context = buildSessionContext(reopened.getEntries());
			expect(JSON.stringify(context.messages)).not.toContain("wf-1");
		} finally {
			await reopened.close();
		}
	});

	it("is inherited by a new child session started from the parent", async () => {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: "work", timestamp: 1 });
		session.linkWorkflow("wf-parent");
		await session.flush();
		const parentFile = session.getSessionFile()!;
		try {
			await session.newSession({ parentSession: parentFile });
			expect(session.getSessionFile()).not.toBe(parentFile);
			expect(session.getWorkflowId()).toBe("wf-parent");

			await session.newSession();
			expect(session.getWorkflowId()).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("is left intact by goal replacement and newer links win", async () => {
		const session = SessionManager.create(cwd);
		try {
			session.appendMessage({ role: "user", content: "work", timestamp: 1 });
			session.linkWorkflow("wf-a");
			session.appendModeChange("goal", { goal: { objective: "first" } });
			session.appendModeChange("goal", { goal: { objective: "replacement" } });
			expect(session.getWorkflowId()).toBe("wf-a");
			session.linkWorkflow("wf-b");
			expect(session.getWorkflowId()).toBe("wf-b");
		} finally {
			await session.close();
		}
	});
});
