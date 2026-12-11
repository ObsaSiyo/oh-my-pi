import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkpointGoal, enqueueGoalResume, loadGoal, setGoalStatus, startGoal } from "../../src/durable/goals";
import { openWakeQueue } from "../../src/durable/wakes";

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "goals-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("goal checkpoints", () => {
	it("persist across restart and resume from the last checkpoint once per checkpoint", () => {
		startGoal(root, "bot-a", "ship the feature", 1);
		checkpointGoal(root, "bot-a", { summary: "tests written", budgetDelta: 2 }, 2);
		checkpointGoal(root, "bot-a", { summary: "impl half done", data: { file: "x.ts" }, budgetDelta: 3 }, 3);

		const goal = loadGoal(root, "bot-a")!;
		expect(goal.budgetUsed).toBe(5);
		expect(goal.checkpoint?.seq).toBe(2);

		const w = enqueueGoalResume(root, openWakeQueue({ root }), "bot-a", 10)!;
		expect(w.prompt).toContain("impl half done");
		expect(w.prompt).toContain('"file":"x.ts"');
		// another supervisor start: same checkpoint, no second wake
		const q = openWakeQueue({ root });
		expect(enqueueGoalResume(root, q, "bot-a", 11)!.id).toBe(w.id);
		expect(q.list("bot-a")).toHaveLength(1);

		setGoalStatus(root, "bot-a", "done", 12);
		expect(enqueueGoalResume(root, q, "bot-a", 13)).toBeUndefined();
	});
});
