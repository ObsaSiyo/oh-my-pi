/**
 * Bot workspaces: an isolated working tree per bot behind {@link WorkspaceAdapter}.
 * The default adapter is a git worktree on branch `bot/<name>`.
 */
import * as path from "node:path";
import { $ } from "bun";

export interface WorkspaceCreateInput {
	botId: string;
	name: string;
	/** Source git repository. */
	repo: string;
	/** Where the working tree goes. */
	dir: string;
}

export interface WorkspaceAdapter {
	kind: string;
	create(input: WorkspaceCreateInput): Promise<{ cwd: string }>;
	remove(input: { cwd: string; repo?: string }): Promise<void>;
}

export const gitWorktreeAdapter: WorkspaceAdapter = {
	kind: "git-worktree",
	async create({ name, repo, dir }) {
		const cwd = path.resolve(dir);
		await $`git -C ${repo} worktree add -q -b ${`bot/${name}`} ${cwd}`.quiet();
		return { cwd };
	},
	async remove({ cwd, repo }) {
		const owner = repo ?? cwd;
		await $`git -C ${owner} worktree remove --force ${cwd}`.quiet();
	},
};
