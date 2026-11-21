/**
 * `--worktree`: before the session starts, create a worktree (or re-attach to an existing one) and
 * make it the process's working directory, so the whole session runs in it.
 */

import { existsSync } from "node:fs";
import {
	attachWorktree,
	autoSlug,
	createWorktree,
	fetchPullRequest,
	git,
	type ManagedWorktree,
	managedWorktreeAt,
	repositoryRoot,
	slugError,
	worktreePathOf,
} from "./git-worktree.ts";

/** The worktree to run in, or why there is none. */
export type StartupWorktree =
	| { kind: "ready"; worktree: ManagedWorktree; created: boolean }
	| { kind: "error"; message: string };

/** Resolve `--worktree [name | #N | pull request URL]` against `cwd`; creates the worktree when it is new. */
export async function prepareStartupWorktree(
	cwd: string,
	request: string | true,
	symlinkDirectories: readonly string[] | undefined,
): Promise<StartupWorktree> {
	try {
		await git(cwd, ["--version"]);
	} catch {
		return { kind: "error", message: "Cannot create a worktree: git is not available." };
	}
	if (managedWorktreeAt(cwd))
		return { kind: "error", message: "Already inside a git worktree. Start Diffra from the main checkout." };
	const root = await repositoryRoot(cwd);
	if (!root) {
		return {
			kind: "error",
			message: `Cannot create a worktree: ${cwd} is not a git repository. Initialize the repo with \`git init\` first.`,
		};
	}
	const pullRequest = request === true ? undefined : pullRequestNumber(request);
	const slug = request === true ? autoSlug() : pullRequest !== undefined ? `pr-${pullRequest}` : request;
	const problem = slugError(slug, { allowPullRequest: pullRequest !== undefined });
	if (problem) return { kind: "error", message: problem };
	try {
		if (existsSync(worktreePathOf(root, slug))) {
			const attached = await attachWorktree(root, slug, cwd);
			if (!attached) {
				return {
					kind: "error",
					message: `${worktreePathOf(root, slug)} exists but is not a worktree of this repository.`,
				};
			}
			return { kind: "ready", worktree: attached, created: false };
		}
		const base = pullRequest !== undefined ? await fetchPullRequest(root, pullRequest) : undefined;
		const worktree = await createWorktree(root, slug, { cwd, base, symlinkDirectories });
		return { kind: "ready", worktree, created: true };
	} catch (error) {
		return {
			kind: "error",
			message: `Cannot create worktree "${slug}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** The number of `#123` or a pull request URL. */
function pullRequestNumber(request: string): number | undefined {
	const match = /^#([1-9]\d{0,8})$/.exec(request) ?? /\/pull\/([1-9]\d{0,8})(?:[/?#].*)?$/.exec(request);
	return match ? Number(match[1]) : undefined;
}
