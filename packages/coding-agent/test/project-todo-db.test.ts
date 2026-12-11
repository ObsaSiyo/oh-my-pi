import { describe, expect, it } from "bun:test";
import {
	type ProjectTodoAuthority,
	type TodoDbItem,
	createProjectTodoDbTool,
	projectTodoRecords,
} from "../src/tools/project-todo-db";

const items: TodoDbItem[] = [
	{ id: 1, project: "omp", title: "a", status: "do", phase: "framed" },
	{ id: 2, project: "other", title: "b", status: "do", phase: "framed" },
];
const authority = (linked: boolean): ProjectTodoAuthority => ({
	bind: (_cwd, requested) =>
		linked && (!requested || requested === "omp")
			? { ok: true, project: "omp", root: "/r", db: "/db", exportDir: "/e" }
			: { ok: false, status: "unsupported", reason: "not linked" },
	authorize: (_b, req) =>
		(req.ids ?? []).some(id => items.find(i => i.id === id)?.project !== "omp")
			? { allow: false, reason: "item belongs to another project" }
			: { allow: true },
	list: b => ({ ok: true, items: items.filter(i => i.project === b.project), withheld: 0 }),
	readback: id => (id === "known" ? { state: "applied", result: "ok" } : { state: "absent" }),
	describe: b => (b.ok ? `todo_db project=${b.project}` : `todo_db unsupported: ${b.reason}`),
	apply: () => "applied",
});

describe("project todo_db host tool", () => {
	it("UI and headless read identical project-scoped records", () => {
		const a = authority(true);
		const ui = projectTodoRecords(a, "/r");
		const headless = createProjectTodoDbTool(a, "/r").execute("c", { op: "list" });
		return headless.then(r => {
			expect(ui.items.map(i => i.id)).toEqual([1]);
			expect(JSON.parse(r.content[0]!.type === "text" ? r.content[0]!.text : "").items).toEqual(ui.items);
		});
	});
	it("unlinked folder is unsupported, never a fallback database", async () => {
		const r = await createProjectTodoDbTool(authority(false), "/x").execute("c", { op: "list" });
		expect(r.isError).toBe(true);
	});
	it("denies out-of-scope id and missing requestId without applying", async () => {
		const t = createProjectTodoDbTool(authority(true), "/r");
		expect((await t.execute("c", { op: "complete", ids: [2], requestId: "r1" })).isError).toBe(true);
		const missing = authority(true);
		missing.authorize = (_b, req) => (req.requestId ? { allow: true } : { allow: false, reason: "needs requestId" });
		let applied = 0;
		missing.apply = () => (applied++, "x");
		expect((await createProjectTodoDbTool(missing, "/r").execute("c", { op: "add" })).isError).toBe(true);
		expect(applied).toBe(0);
	});
	it("readback reports applied/absent by request id", async () => {
		const t = createProjectTodoDbTool(authority(true), "/r");
		const r = await t.execute("c", { op: "readback", requestId: "known" });
		expect(r.content[0]!.type === "text" && r.content[0]!.text).toContain("applied");
		const a = await t.execute("c", { op: "readback", requestId: "nope" });
		expect(a.content[0]!.type === "text" && a.content[0]!.text).toContain("absent");
	});
});
