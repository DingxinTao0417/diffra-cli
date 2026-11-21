import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSandboxPolicy, type SandboxPolicy } from "../src/core/sandbox/policy.ts";
import { buildSeatbeltProfile, wrapWithSeatbelt } from "../src/core/sandbox/seatbelt.ts";

const workspacePolicy: SandboxPolicy = {
	kind: "workspace-write",
	network: false,
	windowsBackend: "unelevated",
	writableFolders: [
		{ path: "/work/app", protectedPaths: ["/work/app/.git", "/work/app/.diffra"] },
		{ path: "/private/tmp", protectedPaths: [] },
	],
};

describe("buildSeatbeltProfile", () => {
	it("denies by default and allows no writes in read-only mode", () => {
		const { profile, params } = buildSeatbeltProfile({
			kind: "read-only",
			network: false,
			windowsBackend: "unelevated",
		});
		expect(profile.startsWith("(version 1)\n(deny default)")).toBe(true);
		expect(profile).toContain("(allow file-read*)");
		expect(profile).not.toContain("(allow file-write*");
		expect(profile).not.toContain("(allow network-outbound)");
		expect(params).toEqual([]);
	});

	it("passes writable and protected folders as parameters and denies the protected ones after the allows", () => {
		const { profile, params } = buildSeatbeltProfile(workspacePolicy);
		expect(params).toEqual([
			["WRITABLE_0", "/work/app"],
			["WRITABLE_0_PROTECTED_0", "/work/app/.git"],
			["WRITABLE_0_PROTECTED_1", "/work/app/.diffra"],
			["WRITABLE_1", "/private/tmp"],
		]);
		const allow = profile.indexOf("(allow file-write*");
		expect(profile.slice(allow)).toContain('(subpath (param "WRITABLE_0"))');
		const protectedDenial =
			'(deny file-write* (literal (param "WRITABLE_0_PROTECTED_0")) (subpath (param "WRITABLE_0_PROTECTED_0")))';
		expect(profile.indexOf(protectedDenial)).toBeGreaterThan(allow);
		expect(profile).toContain(
			'(deny file-write-unlink (require-all (literal (param "WRITABLE_1")) (vnode-type DIRECTORY)))',
		);
		// No path is quoted into the profile itself.
		expect(profile).not.toContain("/work/app");
	});

	it("adds the network rules only when the network is allowed", () => {
		expect(buildSeatbeltProfile(workspacePolicy).profile).not.toContain("(allow network-outbound)");
		expect(buildSeatbeltProfile({ ...workspacePolicy, network: true }).profile).toContain("(allow network-outbound)");
	});

	it("ends with the fcntl and terminal-input denials, so no earlier allow can reopen them", () => {
		const { profile } = buildSeatbeltProfile({ ...workspacePolicy, network: true });
		expect(profile.trimEnd().endsWith("(deny file-ioctl (ioctl-command 2147578994))")).toBe(true);
		expect(profile).toContain("(deny system-fcntl (fcntl-command 80 110))");
	});
});

describe("wrapWithSeatbelt", () => {
	it("runs the command through the system sandbox-exec with the profile and its parameters", () => {
		const launch = wrapWithSeatbelt(workspacePolicy, { command: "/bin/bash", args: ["-c", "ls"], env: { A: "1" } });
		expect(launch.command).toBe("/usr/bin/sandbox-exec");
		expect(launch.args[0]).toBe("-p");
		expect(launch.args.slice(2)).toEqual([
			"-DWRITABLE_0=/work/app",
			"-DWRITABLE_0_PROTECTED_0=/work/app/.git",
			"-DWRITABLE_0_PROTECTED_1=/work/app/.diffra",
			"-DWRITABLE_1=/private/tmp",
			"--",
			"/bin/bash",
			"-c",
			"ls",
		]);
		expect(launch.env).toEqual({ A: "1" });
	});
});

// Real enforcement through the kernel, so only on macOS. On a Mac, run from packages/coding-agent:
// node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/sandbox-seatbelt.test.ts
describe.runIf(process.platform === "darwin")("Seatbelt enforcement on macOS", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function createWorkspace(): string {
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "diffra-seatbelt-")));
		tempDirs.push(dir);
		mkdirSync(join(dir, ".git"));
		writeFileSync(join(dir, ".git", "config"), "[core]\n");
		return dir;
	}

	function run(policy: SandboxPolicy, cwd: string, script: string) {
		const launch = wrapWithSeatbelt(policy, { command: "/bin/bash", args: ["-c", script], env: process.env });
		return spawnSync(launch.command, launch.args, { cwd, env: launch.env, encoding: "utf-8", timeout: 30_000 });
	}

	// Only the working folder is writable, so the temp folder that holds it does not let writes through.
	function workingFolderOnly(cwd: string, network = false): SandboxPolicy {
		const policy = resolveSandboxPolicy(
			{ mode: "workspace-write", network, writableRoots: [], windows: "unelevated" },
			cwd,
		);
		if (policy?.kind !== "workspace-write") throw new Error("expected workspace-write");
		return { ...policy, writableFolders: policy.writableFolders.filter((folder) => folder.path === cwd) };
	}

	it("lets a command write in the working folder", () => {
		const cwd = createWorkspace();
		const result = run(workingFolderOnly(cwd), cwd, "mkdir -p src && echo ok > src/out.txt");
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(join(cwd, "src", "out.txt"), "utf-8")).toBe("ok\n");
	});

	it("stops writes outside the writable folders", () => {
		const cwd = createWorkspace();
		const target = join(homedir(), `diffra-seatbelt-escape-${process.pid}.txt`);
		const result = run(workingFolderOnly(cwd), cwd, `echo no > "${target}"`);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/Operation not permitted/);
	});

	it("keeps .git read-only, including renaming the working folder away", () => {
		const cwd = createWorkspace();
		const policy = workingFolderOnly(cwd);
		expect(run(policy, cwd, "echo x >> .git/config").status).not.toBe(0);
		expect(run(policy, cwd, "mkdir .diffra").status).not.toBe(0);
		expect(run(policy, cwd, "mv .git git-moved").status).not.toBe(0);
		expect(readFileSync(join(cwd, ".git", "config"), "utf-8")).toBe("[core]\n");
	});

	it("reports whether a hard link can carry a write into .git", () => {
		const cwd = createWorkspace();
		const result = run(workingFolderOnly(cwd), cwd, "ln .git/config linked && echo evil >> linked");
		// Seatbelt checks writes by path. If this fails, hard links are a known gap to close.
		expect(readFileSync(join(cwd, ".git", "config"), "utf-8"), result.stderr).toBe("[core]\n");
	});

	it("lets a command write its own output through /dev/stdout and /dev/stderr", () => {
		const cwd = createWorkspace();
		const result = run(workingFolderOnly(cwd), cwd, "echo out > /dev/stdout && echo err > /dev/stderr");
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("out\n");
		expect(result.stderr).toBe("err\n");
	});

	it("does not let /dev/fd reopen a read-only descriptor for writing", () => {
		const cwd = createWorkspace();
		const result = run(workingFolderOnly(cwd), cwd, "exec 3< .git/config && echo evil >> /dev/fd/3");
		expect(result.status).not.toBe(0);
		expect(readFileSync(join(cwd, ".git", "config"), "utf-8")).toBe("[core]\n");
	});

	it("runs common tools in read-only mode", () => {
		const cwd = createWorkspace();
		const policy: SandboxPolicy = { kind: "read-only", network: false, windowsBackend: "unelevated" };
		const script =
			'git --version && node -e "console.log(require(\'os\').cpus().length > 0)" && python3 -c "print(1)"';
		const result = run(policy, cwd, script);
		expect(result.status, result.stderr).toBe(0);
	});

	it("blocks the network unless it is allowed", () => {
		const cwd = createWorkspace();
		const script = "curl -sS --max-time 10 -o /dev/null https://example.com";
		expect(run(workingFolderOnly(cwd), cwd, script).status).not.toBe(0);
		const allowed = run(workingFolderOnly(cwd, true), cwd, script);
		expect(allowed.status, allowed.stderr).toBe(0);
	});
});
