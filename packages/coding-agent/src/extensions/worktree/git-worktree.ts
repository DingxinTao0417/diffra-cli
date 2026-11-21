/**
 * Git worktrees that Diffra manages: `<repository root>/.diffra/worktrees/<name>` on branch
 * `worktree-<name>`. Creating, re-attaching, inspecting, and removing them, refusing anything that
 * would lose work.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const WORKTREES_DIR = join(".diffra", "worktrees");
export const BRANCH_PREFIX = "worktree-";
/** Records the session that owns a worktree; excluded from git. */
export const SESSION_MARKER = ".diffra-session";

const GIT_TIMEOUT_MS = 30_000;

/** A worktree Diffra created or re-attached. A type alias so it is JSON data. */
export type ManagedWorktree = {
	slug: string;
	worktreePath: string;
	worktreeBranch: string;
	originalCwd: string;
	originalBranch: string;
	/** HEAD before the worktree was created, to count the commits made in it. */
	originalHeadCommit: string;
};

/** What `git status` shows in a worktree. */
export type WorktreeChanges = { tracked: number; untracked: number };

/** Run git in `cwd`; rejects with git's message. */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true });
		return stdout.trim();
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
	}
}

/** The root of the repository `cwd` is in, or undefined outside a git repository. */
export async function repositoryRoot(cwd: string): Promise<string | undefined> {
	try {
		return resolve(await git(cwd, ["rev-parse", "--show-toplevel"]));
	} catch {
		return undefined;
	}
}

/** The managed worktree `path` is in: its root and name, or undefined. */
export function managedWorktreeAt(path: string): { root: string; slug: string } | undefined {
	const parts = resolve(path).split(sep);
	for (let index = parts.length - 3; index >= 0; index--) {
		if (parts[index] === ".diffra" && parts[index + 1] === "worktrees" && parts[index + 2]) {
			return { root: parts.slice(0, index + 3).join(sep), slug: parts[index + 2] };
		}
	}
	return undefined;
}

/** Why a worktree name is not allowed, or undefined. `pr-<n>` is reserved for pull request worktrees. */
export function slugError(slug: string, options: { allowPullRequest: boolean }): string | undefined {
	if (slug.length === 0) return "Worktree name must be a non-empty string.";
	if (slug.length > 64) return "Worktree name must be at most 64 characters.";
	if (!/^[a-zA-Z0-9._-]+$/.test(slug)) {
		return "Worktree name may only contain letters, digits, dots, underscores, and hyphens.";
	}
	if (slug.includes("..") || slug.startsWith(".") || slug.startsWith("-")) {
		return 'Worktree name must not start with "." or "-" or contain "..".';
	}
	if (/^pr-[1-9]\d{0,8}$/.test(slug) && !options.allowPullRequest) {
		return 'Worktree name must not look like "pr-<number>": that shape is reserved for PR-backed worktrees.';
	}
	return undefined;
}

const ADJECTIVES = ["brisk", "calm", "clever", "eager", "gentle", "keen", "lively", "quiet", "steady", "swift"];
const NOUNS = ["badger", "comet", "falcon", "harbor", "lantern", "maple", "otter", "river", "summit", "willow"];

/** A name like `swift-otter-1a2b3c`. */
export function autoSlug(): string {
	const pick = (words: readonly string[]) => words[randomBytes(1)[0] % words.length];
	return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${randomBytes(3).toString("hex")}`;
}

/** Where a named worktree of `root` lives. */
export function worktreePathOf(root: string, slug: string): string {
	return join(root, WORKTREES_DIR, slug);
}

/** Create a worktree on a new branch from the current branch, or from `base` (a commit) when given. */
export async function createWorktree(
	root: string,
	slug: string,
	options: { cwd: string; base?: string; symlinkDirectories?: readonly string[] },
): Promise<ManagedWorktree> {
	const worktreePath = worktreePathOf(root, slug);
	if (existsSync(worktreePath)) throw new Error(`A worktree named "${slug}" already exists at ${worktreePath}.`);
	const originalHeadCommit = await git(root, ["rev-parse", "HEAD"]);
	const originalBranch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const worktreeBranch = `${BRANCH_PREFIX}${slug}`;
	await excludeFromGit(root);
	mkdirSync(dirname(worktreePath), { recursive: true });
	const base = options.base ?? (originalBranch === "HEAD" ? originalHeadCommit : originalBranch);
	await git(root, ["worktree", "add", "-b", worktreeBranch, worktreePath, base]);
	for (const entry of options.symlinkDirectories ?? []) linkDirectory(root, worktreePath, entry);
	return { slug, worktreePath, worktreeBranch, originalCwd: options.cwd, originalBranch, originalHeadCommit };
}

/** Describe an existing worktree of `root` at `path`; undefined when it is not one. */
export async function attachWorktree(root: string, slug: string, cwd: string): Promise<ManagedWorktree | undefined> {
	const worktreePath = worktreePathOf(root, slug);
	if (!existsSync(join(worktreePath, ".git"))) return undefined;
	const registered = await git(root, ["worktree", "list", "--porcelain"]);
	// git prints real paths; the repository may have been reached through a link or junction.
	const paths = registered
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => realPath(line.slice("worktree ".length)));
	if (!paths.includes(realPath(worktreePath))) return undefined;
	const worktreeBranch = await git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return {
		slug,
		worktreePath,
		worktreeBranch,
		originalCwd: cwd,
		originalBranch: await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
		originalHeadCommit: await git(worktreePath, ["rev-parse", "HEAD"]),
	};
}

function realPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		// A path that no longer exists cannot match an existing worktree.
		return resolve(path);
	}
}

/** The commit of pull request `number` from `origin`, fetched now. */
export async function fetchPullRequest(root: string, number: number): Promise<string> {
	await git(root, ["fetch", "origin", `pull/${number}/head`]);
	// Pin the commit at once: another fetch could move FETCH_HEAD.
	return git(root, ["rev-parse", "FETCH_HEAD"]);
}

/** Keep worktrees and session markers out of the main checkout's `git status`. */
async function excludeFromGit(root: string): Promise<void> {
	const common = resolve(root, await git(root, ["rev-parse", "--git-common-dir"]));
	const path = join(common, "info", "exclude");
	const current = existsSync(path) ? readFileSync(path, "utf-8") : "";
	const missing = [`/${WORKTREES_DIR.split(sep).join("/")}/`, `/${SESSION_MARKER}`].filter(
		(rule) => !current.split(/\r?\n/).includes(rule),
	);
	if (missing.length === 0) return;
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${current === "" || current.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
}

/** Link `entry` (relative to the repository root) into the worktree; skipped when unusable. */
function linkDirectory(root: string, worktreePath: string, entry: string): void {
	if (isAbsolute(entry) || normalize(entry).split(/[\\/]/).includes("..")) return;
	const source = join(root, entry);
	const target = join(worktreePath, entry);
	if (!existsSync(source) || existsSync(target)) return;
	mkdirSync(dirname(target), { recursive: true });
	// Junctions need no extra rights on Windows; elsewhere the type is ignored.
	symlinkSync(source, target, "junction");
}

/** Record the session that owns the worktree. */
export function writeSessionMarker(worktreePath: string, sessionId: string): void {
	writeFileSync(join(worktreePath, SESSION_MARKER), `${sessionId}\n`);
}

/** The session that owns the worktree, or undefined when no marker was written. */
export function readSessionMarker(worktreePath: string): string | undefined {
	const path = join(worktreePath, SESSION_MARKER);
	return existsSync(path) ? readFileSync(path, "utf-8").trim() : undefined;
}

/** Tracked changes and untracked files in the worktree. */
export async function countChanges(worktreePath: string): Promise<WorktreeChanges> {
	const lines = (await git(worktreePath, ["status", "--porcelain"])).split("\n").filter(Boolean);
	const untracked = lines.filter((line) => line.startsWith("??")).length;
	return { tracked: lines.length - untracked, untracked };
}

/** Commits on `branch` that no other local branch or remote branch has. */
export async function unmergedCommits(root: string, branch: string): Promise<number> {
	const count = await git(root, [
		"rev-list",
		"--count",
		`refs/heads/${branch}`,
		"--not",
		// Patterns for --branches name branches without refs/heads/.
		`--exclude=${branch}`,
		"--branches",
		"--remotes",
	]);
	return Number(count);
}

/** Commits made in the worktree since it was created. */
export async function newCommits(worktreePath: string, since: string): Promise<number> {
	return Number(await git(worktreePath, ["rev-list", "--count", `${since}..HEAD`]));
}

/** Remove the worktree and delete its branch when that loses nothing; says what was kept. */
export async function removeWorktree(
	root: string,
	worktree: { worktreePath: string; worktreeBranch: string },
	force: boolean,
): Promise<{ branchDeleted: boolean }> {
	await git(root, ["worktree", "remove", ...(force ? ["--force"] : []), worktree.worktreePath]);
	if (!worktree.worktreeBranch.startsWith(BRANCH_PREFIX)) return { branchDeleted: false };
	try {
		await git(root, ["branch", "-d", worktree.worktreeBranch]);
		return { branchDeleted: true };
	} catch {
		// `branch -d` refuses a branch with commits found nowhere else; the branch stays.
		return { branchDeleted: false };
	}
}
