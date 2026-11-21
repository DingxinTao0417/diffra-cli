/**
 * Worktrees as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createWorktreeExtension()` to their extension factories.
 *
 * `enter_worktree` creates an isolated git worktree mid-session and tells the model to use its path
 * for all file work; `exit_worktree` keeps or removes it. A session started with `--worktree` runs in
 * one. The active worktree shows in the footer and is recorded in the session, so a resumed session
 * is reminded of it.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "../../core/extensions/diffra-ai-extension-view.ts";
import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import {
	attachWorktree,
	autoSlug,
	BRANCH_PREFIX,
	countChanges,
	createWorktree,
	git,
	type ManagedWorktree,
	managedWorktreeAt,
	readSessionMarker,
	removeWorktree,
	repositoryRoot,
	slugError,
	unmergedCommits,
	worktreePathOf,
	writeSessionMarker,
} from "./git-worktree.ts";

/** Custom entry type recording the active worktree; `null` when none. */
export const WORKTREE_ENTRY = "diffra.worktree";

/** Data of a worktree entry. A type alias so it is JSON data. */
export type WorktreeEntryData = { worktree: ManagedWorktree | null };

export const ENTER_WORKTREE_TOOL_NAME = "enter_worktree";
export const EXIT_WORKTREE_TOOL_NAME = "exit_worktree";

const STATUS_KEY = "worktree";
const RESUME_NOTE_TYPE = "worktree-resumed";

const enterSchema = Type.Object(
	{
		name: Type.Optional(
			Type.String({
				description:
					"Worktree name: letters, digits, dots, underscores, and hyphens, at most 64 characters. Omit for a generated name.",
			}),
		),
	},
	{ additionalProperties: false },
);

const ENTER_DESCRIPTION = `Create an isolated git worktree of this repository at .diffra/worktrees/<name>, on a new branch worktree-<name> from the current branch, and work there.

Use it only when the user explicitly asks for a worktree. The session's working directory does not change: after this call, use the returned absolute path for every file operation and shell command (cd into it) until you call exit_worktree.`;

const exitSchema = Type.Object(
	{
		name: Type.String({ description: "Name of the worktree, as enter_worktree created it." }),
		action: StringEnum(["keep", "remove"] as const, {
			description: "keep: leave the worktree and its branch on disk. remove: delete the worktree and its branch.",
		}),
		discard_changes: Type.Optional(
			Type.Boolean({ description: "With remove: delete even though the worktree has uncommitted changes." }),
		),
	},
	{ additionalProperties: false },
);

const EXIT_DESCRIPTION = `Leave a worktree created by enter_worktree: keep it on disk, or remove it with its branch.

remove refuses when the worktree has uncommitted changes (unless discard_changes is true), when its branch has commits no other branch or remote has, or when another session owns it. Ask the user before discarding changes.`;

/** Create the worktree extension. */
export function createWorktreeExtension(): ExtensionFactory {
	return (diffra) => {
		let active: ManagedWorktree | undefined;
		let resumeNote: string | undefined;

		diffra.on("session_start", async (event, ctx) => {
			active = readWorktree(ctx.sessionManager.getBranch()) ?? undefined;
			resumeNote = undefined;
			const own = managedWorktreeAt(ctx.cwd);
			if (own && !readSessionMarker(own.root)) writeSessionMarker(own.root, ctx.sessionManager.getSessionId());
			if (active && !existsSync(active.worktreePath)) {
				active = undefined;
				diffra.appendEntry<WorktreeEntryData>(WORKTREE_ENTRY, { worktree: null });
			} else if (active && event.reason !== "reload") {
				resumeNote = `[Resumed] Active worktree: "${active.slug}" at ${active.worktreePath} (branch: ${active.worktreeBranch}). Continue using this path for all file operations.`;
			}
			if (!active && own) active = await attachWorktree(resolve(own.root, "..", "..", ".."), own.slug, ctx.cwd);
			updateStatus(ctx);
		});

		diffra.on("before_agent_start", () => {
			const note = resumeNote;
			resumeNote = undefined;
			return note ? { message: { customType: RESUME_NOTE_TYPE, content: note, display: false } } : undefined;
		});

		diffra.registerTool({
			name: ENTER_WORKTREE_TOOL_NAME,
			label: "EnterWorktree",
			description: ENTER_DESCRIPTION,
			parameters: enterSchema,
			executionMode: "sequential",
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				if (active || managedWorktreeAt(ctx.cwd)) {
					throw new Error("Already inside a git worktree. Call exit_worktree first, then enter_worktree again.");
				}
				const root = await requireRepository(ctx.cwd);
				const slug = params.name?.trim() || autoSlug();
				const problem = slugError(slug, { allowPullRequest: false });
				if (problem) throw new Error(problem);
				const worktree = await createWorktree(root, slug, {
					cwd: ctx.cwd,
					symlinkDirectories: diffra.getSettings().worktree?.symlinkDirectories,
				});
				writeSessionMarker(worktree.worktreePath, ctx.sessionManager.getSessionId());
				setActive(worktree, ctx);
				const result = {
					worktreePath: worktree.worktreePath,
					worktreeBranch: worktree.worktreeBranch,
					message: `Created worktree "${slug}" at ${worktree.worktreePath} on branch ${worktree.worktreeBranch}. Use this absolute path for all subsequent file operations until you call exit_worktree.`,
				};
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: undefined };
			},
		});

		diffra.registerTool({
			name: EXIT_WORKTREE_TOOL_NAME,
			label: "ExitWorktree",
			description: EXIT_DESCRIPTION,
			parameters: exitSchema,
			executionMode: "sequential",
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const problem = slugError(params.name, { allowPullRequest: true });
				if (problem) throw new Error(problem);
				const own = managedWorktreeAt(ctx.cwd);
				const root = own ? resolve(own.root, "..", "..", "..") : await requireRepository(ctx.cwd);
				const path = worktreePathOf(root, params.name);
				if (!existsSync(path)) throw new Error(`Worktree "${params.name}" not found at ${path}.`);
				const leaving = active?.slug === params.name;
				const text =
					params.action === "keep"
						? `Kept worktree "${params.name}" at ${path}. Resume work there by referencing this path, or remove it later with exit_worktree.`
						: await remove(root, path, params.name, params.discard_changes === true, ctx);
				// The worktree a session was started in stays its worktree.
				if (leaving && managedWorktreeAt(ctx.cwd)?.slug !== params.name) setActive(undefined, ctx);
				return { content: [{ type: "text", text }], details: undefined };
			},
		});

		/** Remove a worktree when no work would be lost; throws with the reason otherwise. */
		async function remove(
			root: string,
			path: string,
			name: string,
			discard: boolean,
			ctx: ExtensionContext,
		): Promise<string> {
			if (managedWorktreeAt(ctx.cwd)?.slug === name) {
				throw new Error(
					`This session runs in worktree "${name}". Exit Diffra first, then remove it with \`git worktree remove ${path}\`.`,
				);
			}
			const owner = readSessionMarker(path);
			if (owner && owner !== ctx.sessionManager.getSessionId()) {
				throw new Error(
					`Worktree "${name}" belongs to another session (${owner}). If that session has ended, remove it with \`git worktree remove ${path}\`.`,
				);
			}
			let changes: { tracked: number; untracked: number };
			try {
				changes = await countChanges(path);
			} catch (error) {
				throw new Error(
					`Cannot inspect worktree "${name}": ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (changes.tracked + changes.untracked > 0 && !discard) {
				throw new Error(
					`Refusing to remove worktree "${name}" — it has ${changes.tracked} tracked change(s) and ${changes.untracked} untracked file(s). Commit or stash first, or call again with discard_changes: true.`,
				);
			}
			const branch = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
			if (branch.startsWith(BRANCH_PREFIX)) {
				const unmerged = await unmergedCommits(root, branch);
				if (unmerged > 0) {
					throw new Error(
						`Refusing to remove worktree "${name}" — branch ${branch} has ${unmerged} commit(s) that no other branch or remote has. Merge or push them first.`,
					);
				}
			}
			const { branchDeleted } = await removeWorktree(
				root,
				{ worktreePath: path, worktreeBranch: branch },
				changes.tracked + changes.untracked > 0,
			);
			return `Removed worktree "${name}" at ${path}${branchDeleted ? ` and deleted branch ${branch}` : branch.startsWith(BRANCH_PREFIX) ? `; branch ${branch} was kept` : ""}.`;
		}

		function setActive(worktree: ManagedWorktree | undefined, ctx: ExtensionContext): void {
			active = worktree;
			diffra.appendEntry<WorktreeEntryData>(WORKTREE_ENTRY, { worktree: worktree ?? null });
			updateStatus(ctx);
		}

		/** `⎇ <branch> (<name>)` in the footer, unless `ui.hideBuiltinWorktreeIndicator`. */
		function updateStatus(ctx: ExtensionContext): void {
			if (!ctx.hasUI) return;
			const hidden = diffra.getSettings().ui?.hideBuiltinWorktreeIndicator === true;
			ctx.ui.setStatus(
				STATUS_KEY,
				active && !hidden ? ctx.ui.theme.fg("accent", `⎇ ${active.worktreeBranch} (${active.slug})`) : undefined,
			);
		}

		/** The repository root of `cwd`, or a clear error. */
		async function requireRepository(cwd: string): Promise<string> {
			try {
				await git(cwd, ["--version"]);
			} catch {
				throw new Error("Cannot create a worktree: git is not available.");
			}
			const root = await repositoryRoot(cwd);
			if (!root) {
				throw new Error(
					`Cannot create a worktree: ${cwd} is not a git repository. Initialize the repo with \`git init\` first.`,
				);
			}
			return root;
		}
	};
}

/** The worktree recorded on `branch`; `null` after an exit, undefined when none was recorded. */
export function readWorktree(branch: readonly SessionEntry[]): ManagedWorktree | null | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "custom" && entry.customType === WORKTREE_ENTRY) {
			return (entry.data as WorktreeEntryData).worktree;
		}
	}
	return undefined;
}

export default createWorktreeExtension();
