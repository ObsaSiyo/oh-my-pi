import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";

/** Project-task record as the native todo store reports it. */
export interface TodoDbItem {
	id: number;
	project: string;
	title: string;
	status: string;
	phase: string;
}
export type TodoDbBinding =
	| { ok: true; project: string; root: string; db: string; exportDir: string }
	| { ok: false; status: "unsupported"; reason: string };
export interface TodoDbRequest {
	op: string;
	requestId?: string;
	ids?: number[];
	project?: string;
	globalAuthorization?: boolean;
}
export type TodoDbDecision = { allow: true } | { allow: false; reason: string };

/** Host-side view of todo-matrix's `todo-authority.ts` plus the native store; the extension owns state, the host owns binding and permission. */
export interface ProjectTodoAuthority {
	bind(cwd: string, requested?: string): TodoDbBinding;
	authorize(bound: TodoDbBinding, req: TodoDbRequest): TodoDbDecision;
	list(bound: Extract<TodoDbBinding, { ok: true }>): { ok: true; items: TodoDbItem[]; withheld: number };
	readback(requestId: string): { state: "applied"; result: string } | { state: "absent" };
	describe(bound: TodoDbBinding): string;
	/** Native write (transaction, caps, history, requestId replay). */
	apply(req: TodoDbRequest & Record<string, unknown>): string;
}

/** The one read path both the UI panel and headless runs use. */
export function projectTodoRecords(authority: ProjectTodoAuthority, cwd: string, requested?: string) {
	const bound = authority.bind(cwd, requested);
	if (!bound.ok) return { ok: false as const, reason: bound.reason, items: [] as TodoDbItem[], withheld: 0 };
	return authority.list(bound);
}

const schema = type({
	op: type("string"),
	"requestId?": type("string"),
	"ids?": type("number").array(),
	"project?": type("string"),
	"globalAuthorization?": type("boolean"),
});

const text = (t: string, isError = false): AgentToolResult<undefined> => ({
	content: [{ type: "text", text: t }],
	details: undefined,
	...(isError ? { isError: true } : {}),
});

export function createProjectTodoDbTool(authority: ProjectTodoAuthority, cwd: string) {
	return {
		name: "todo_db",
		label: "Project todos",
		description: "Project-scoped todo_db: reads, readback by requestId, and authorized writes over the bound project.",
		parameters: schema,
		approval: "write" as const,
		async execute(_id: string, params: typeof schema.infer): Promise<AgentToolResult<undefined>> {
			const bound = authority.bind(cwd, params.project);
			if (!bound.ok) return text(authority.describe(bound), true);
			if (params.op === "list") return text(JSON.stringify(authority.list(bound)));
			if (params.op === "readback") {
				if (!params.requestId) return text("readback needs requestId", true);
				const r = authority.readback(params.requestId);
				return text(r.state === "applied" ? `applied: ${r.result}` : "absent: no record; inspect history before any new attempt");
			}
			const d = authority.authorize(bound, params);
			if (!d.allow) return text(d.reason, true);
			return text(authority.apply(params));
		},
	};
}
