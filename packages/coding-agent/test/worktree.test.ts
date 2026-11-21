import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import {
	attachWorktree,
	countChanges,
	createWorktree,
	managedWorktreeAt,
	removeWorktree,
	slugError,
	unmergedCommits,
} from "../src/extensions/worktree/git-worktree.ts";
import { prepareStartupWorktree } from "../src/extensions/worktree/startup.ts";

const run = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		encoding: "utf-8",
	}).trim();

describe("worktrees", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** A repository on branch `main` with one commit. */
	function repository(): string {
		const dir = resolve(mkdtempSync(join(tmpdir(), "diffra-worktree-")));
		directories.push(dir);
		run(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "README.md"), "hello\n");
		run(dir, "add", "README.md");
		run(dir, "commit", "-q", "-m", "init");
		return dir;
	}

	it("validates names", () => {
		expect(slugError("feature-x.1", { allowPullRequest: false })).toBeUndefined();
		expect(slugError("", { allowPullRequest: false })).toBe("Worktree name must be a non-empty string.");
		expect(slugError("a".repeat(65), { allowPullRequest: false })).toBe(
			"Worktree name must be at most 64 characters.",
		);
		expect(slugError("a b", { allowPullRequest: false })).toBe(
			"Worktree name may only contain letters, digits, dots, underscores, and hyphens.",
		);
		expect(slugError(".hidden", { allowPullRequest: false })).toBe(
			'Worktree name must not start with "." or "-" or contain "..".',
		);
		expect(slugError("pr-12", { allowPullRequest: false })).toBe(
			'Worktree name must not look like "pr-<number>": that shape is reserved for PR-backed worktrees.',
		);
		expect(slugError("pr-12", { allowPullRequest: true })).toBeUndefined();
	});

	it("creates a worktree on a new branch, hidden from the main checkout's status", async () => {
		const root = repository();
		mkdirSync(join(root, "node_modules"));
		writeFileSync(join(root, ".gitignore"), "node_modules/\n");
		const worktree = await createWorktree(root, "feature", {
			cwd: root,
			symlinkDirectories: ["node_modules", "../x"],
		});
		expect(worktree).toMatchObject({
			slug: "feature",
			worktreePath: join(root, ".diffra", "worktrees", "feature"),
			worktreeBranch: "worktree-feature",
			originalBranch: "main",
		});
		expect(run(worktree.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("worktree-feature");
		expect(lstatSync(join(worktree.worktreePath, "node_modules")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(root, ".git", "info", "exclude"), "utf-8")).toContain(
			"/.diffra/worktrees/\n/.diffra-session\n",
		);
		expect(run(root, "status", "--porcelain")).toBe("?? .gitignore");
		expect(managedWorktreeAt(join(worktree.worktreePath, "src"))).toEqual({
			root: worktree.worktreePath,
			slug: "feature",
		});
		await expect(createWorktree(root, "feature", { cwd: root })).rejects.toThrow(
			'A worktree named "feature" already exists',
		);
	});

	it("counts changes, finds commits only the worktree branch has, and removes a clean worktree with its branch", async () => {
		const root = repository();
		const worktree = await createWorktree(root, "work", { cwd: root });
		writeFileSync(join(worktree.worktreePath, "README.md"), "changed\n");
		writeFileSync(join(worktree.worktreePath, "new.txt"), "new\n");
		expect(await countChanges(worktree.worktreePath)).toEqual({ tracked: 1, untracked: 1 });
		run(worktree.worktreePath, "add", "-A");
		run(worktree.worktreePath, "commit", "-q", "-m", "work");
		expect(await unmergedCommits(root, "worktree-work")).toBe(1);
		run(root, "merge", "-q", "worktree-work");
		expect(await unmergedCommits(root, "worktree-work")).toBe(0);
		expect(await removeWorktree(root, worktree, false)).toEqual({ branchDeleted: true });
		expect(existsSync(worktree.worktreePath)).toBe(false);
		expect(run(root, "branch", "--list", "worktree-work")).toBe("");
	});

	it("re-attaches to an existing worktree and rejects a plain directory", async () => {
		const root = repository();
		await createWorktree(root, "again", { cwd: root });
		expect(await attachWorktree(root, "again", root)).toMatchObject({
			slug: "again",
			worktreeBranch: "worktree-again",
		});
		mkdirSync(join(root, ".diffra", "worktrees", "plain"), { recursive: true });
		expect(await attachWorktree(root, "plain", root)).toBeUndefined();
	});
});

describe("--worktree", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const temp = () => {
		const dir = resolve(mkdtempSync(join(tmpdir(), "diffra-worktree-start-")));
		directories.push(dir);
		return dir;
	};

	it("parses a name, #N, a URL, or no value", () => {
		expect(parseArgs(["--worktree"]).worktree).toBe(true);
		expect(parseArgs(["--worktree", "--offline"]).worktree).toBe(true);
		expect(parseArgs(["--worktree", "feature"]).worktree).toBe("feature");
		expect(parseArgs(["--worktree=#12"]).worktree).toBe("#12");
		expect(parseArgs(["--worktree="]).worktree).toBe(true);
	});

	it("refuses outside a repository and with an invalid name", async () => {
		const dir = temp();
		expect(await prepareStartupWorktree(dir, true, undefined)).toEqual({
			kind: "error",
			message: `Cannot create a worktree: ${dir} is not a git repository. Initialize the repo with \`git init\` first.`,
		});
		run(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "a.txt"), "a\n");
		run(dir, "add", "a.txt");
		run(dir, "commit", "-q", "-m", "init");
		expect(await prepareStartupWorktree(dir, "-bad", undefined)).toMatchObject({ kind: "error" });
	});

	it("creates a named worktree, re-attaches to it, and checks out a pull request by number", async () => {
		const origin = temp();
		run(origin, "init", "-q", "-b", "main");
		writeFileSync(join(origin, "a.txt"), "a\n");
		run(origin, "add", "a.txt");
		run(origin, "commit", "-q", "-m", "init");
		run(origin, "checkout", "-q", "-b", "feature");
		writeFileSync(join(origin, "b.txt"), "b\n");
		run(origin, "add", "b.txt");
		run(origin, "commit", "-q", "-m", "pr");
		run(origin, "update-ref", "refs/pull/7/head", "HEAD");
		const prHead = run(origin, "rev-parse", "HEAD");
		run(origin, "checkout", "-q", "main");
		const clone = join(temp(), "clone");
		execFileSync("git", ["clone", "-q", origin, clone]);

		const created = await prepareStartupWorktree(clone, "named", undefined);
		expect(created).toMatchObject({ kind: "ready", created: true, worktree: { slug: "named" } });
		expect(await prepareStartupWorktree(clone, "named", undefined)).toMatchObject({ kind: "ready", created: false });
		const pr = await prepareStartupWorktree(clone, "#7", undefined);
		expect(pr).toMatchObject({ kind: "ready", worktree: { slug: "pr-7", worktreeBranch: "worktree-pr-7" } });
		if (pr.kind !== "ready") throw new Error(pr.message);
		expect(run(pr.worktree.worktreePath, "rev-parse", "HEAD")).toBe(prHead);
	});
});
