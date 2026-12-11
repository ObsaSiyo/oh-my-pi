/**
 * Long-running goals (D7): the goal, its state, budget usage and last checkpoint persist per
 * bot in `<bot dir>/goal.json`, so the supervisor can resume it on the next wake.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BotId, WakeRecord } from "./types";
import type { WakeQueue } from "./wakes";

export interface GoalCheckpoint {
	seq: number;
	at: number;
	summary: string;
	/** Free-form progress data the agent wants back on resume. */
	data?: unknown;
}

export interface GoalRecord {
	id: string;
	botId: BotId;
	objective: string;
	status: "active" | "paused" | "done" | "abandoned";
	budgetUsed: number;
	createdAt: number;
	updatedAt: number;
	checkpoint?: GoalCheckpoint;
}

function goalFile(root: string, botId: BotId): string {
	return path.join(root, botId, "goal.json");
}

export function loadGoal(root: string, botId: BotId): GoalRecord | undefined {
	try {
		return JSON.parse(fs.readFileSync(goalFile(root, botId), "utf8")) as GoalRecord;
	} catch {
		return undefined;
	}
}

function saveGoal(root: string, goal: GoalRecord): GoalRecord {
	const file = goalFile(root, goal.botId);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(goal, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
	return goal;
}

export function startGoal(root: string, botId: BotId, objective: string, now: number): GoalRecord {
	return saveGoal(root, {
		id: `goal-${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
		botId,
		objective,
		status: "active",
		budgetUsed: 0,
		createdAt: now,
		updatedAt: now,
	});
}

/** Record progress: a new checkpoint (sequence increments) and the budget spent since the last one. */
export function checkpointGoal(
	root: string,
	botId: BotId,
	input: { summary: string; data?: unknown; budgetDelta?: number },
	now: number,
): GoalRecord {
	const goal = loadGoal(root, botId);
	if (!goal) throw new Error(`No goal for ${botId}`);
	return saveGoal(root, {
		...goal,
		budgetUsed: goal.budgetUsed + (input.budgetDelta ?? 0),
		updatedAt: now,
		checkpoint: { seq: (goal.checkpoint?.seq ?? 0) + 1, at: now, summary: input.summary, data: input.data },
	});
}

export function setGoalStatus(root: string, botId: BotId, status: GoalRecord["status"], now: number): GoalRecord {
	const goal = loadGoal(root, botId);
	if (!goal) throw new Error(`No goal for ${botId}`);
	return saveGoal(root, { ...goal, status, updatedAt: now });
}

export function goalResumePrompt(goal: GoalRecord): string {
	const lines = [`Resume your long-running goal (${goal.id}).`, `Objective: ${goal.objective}`];
	lines.push(`Budget used so far: ${goal.budgetUsed}`);
	if (goal.checkpoint) {
		lines.push(`Last checkpoint #${goal.checkpoint.seq}: ${goal.checkpoint.summary}`);
		if (goal.checkpoint.data !== undefined) lines.push(`Checkpoint data: ${JSON.stringify(goal.checkpoint.data)}`);
	} else {
		lines.push("No checkpoint yet; start from the beginning.");
	}
	return lines.join("\n");
}

/**
 * Enqueue the resume wake for an active goal. Keyed by goal id and checkpoint, so repeated
 * calls (e.g. on every supervisor start) enqueue at most one wake per checkpoint.
 */
export function enqueueGoalResume(root: string, queue: WakeQueue, botId: BotId, now: number): WakeRecord | undefined {
	const goal = loadGoal(root, botId);
	if (!goal || goal.status !== "active") return undefined;
	return queue.enqueueWake(botId, {
		dueAt: now,
		source: { kind: "goal", ref: goal.id },
		prompt: goalResumePrompt(goal),
		requestId: `goal:${goal.id}:${goal.checkpoint?.seq ?? 0}`,
	});
}
