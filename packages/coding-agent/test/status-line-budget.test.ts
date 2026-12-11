import { afterEach, expect, it, vi } from "bun:test";
import * as visibility from "@oh-my-pi/pi-coding-agent/budget/visibility";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
});

it("shows the linked workflow's budget segment under the default status line", async () => {
	vi.spyOn(visibility, "sessionBudgetSnapshot").mockResolvedValue({
		workflowId: "wf-live",
		scope: "workflow",
		unit: "usd",
		period: { start: "2026-12-11T00:00:00.000Z" },
		ceiling: 5,
		reserved: 0.2,
		measured: 1,
		estimated: 0,
		unknown: 0,
		remaining: 3.8,
		provenance: "provider-measured",
		status: "active",
		partial: 0,
		overrun: 0,
		exclusions: [...visibility.COST_EXCLUSIONS],
		source: "workflow",
		spent: 1,
		byChannel: { main: 1 },
		operations: [],
		provenanceCounts: { measured: 1, estimated: 0, unknown: 0 },
		historicalGap: 0,
		warnings: [],
	});
	const session = statusSession({ sessionManager: { getWorkflowId: () => "wf-live" } });
	const line = statusLine(session);
	await flushStatus();
	expect(lineText(line, 240)).toContain("budget $1.20/$5.00");
});
