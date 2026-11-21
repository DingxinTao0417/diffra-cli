import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import {
	checkSandboxWrite,
	resolveSandboxPolicy,
	type SandboxConfig,
	type SandboxPolicy,
} from "../src/core/sandbox/policy.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

// The tools under test read only `cwd` from their context, and fall back to their own folder without it.
const toolContext = {} as ExtensionToolContext;

const tempDirs: string[] = [];

// Real paths, because the policy compares canonical paths and the temp folder can be a symlink (macOS) or a
// short 8.3 name (Windows).
function createTempDir(): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "diffra-sandbox-policy-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
	return { mode: "workspace-write", network: false, writableRoots: [], windows: "unelevated", ...overrides };
}

function workspacePolicy(cwd: string, overrides: Partial<SandboxConfig> = {}): SandboxPolicy {
	const policy = resolveSandboxPolicy(config(overrides), cwd);
	if (!policy) throw new Error("expected a policy");
	return policy;
}

// The test folders live in the temp folder, which workspace-write allows, so "outside" needs a policy without it.
function onlyWorkingFolder(cwd: string): SandboxPolicy {
	return {
		kind: "workspace-write",
		network: false,
		windowsBackend: "unelevated",
		writableFolders: [{ path: cwd, protectedPaths: [join(cwd, ".git")] }],
	};
}

describe("resolveSandboxPolicy", () => {
	it("returns no policy while the sandbox is off", () => {
		expect(resolveSandboxPolicy(config({ mode: "off" }), createTempDir())).toBeUndefined();
	});

	it("keeps the network setting and the Windows backend in read-only mode", () => {
		expect(
			resolveSandboxPolicy(config({ mode: "read-only", network: true, windows: "elevated" }), createTempDir()),
		).toEqual({ kind: "read-only", network: true, windowsBackend: "elevated" });
	});

	it("allows the working folder, the temp folder, and writableRoots, each with its protected folders", () => {
		const cwd = createTempDir();
		const extra = createTempDir();
		const policy = workspacePolicy(cwd, { writableRoots: [extra, cwd] });
		if (policy.kind !== "workspace-write") throw new Error("expected workspace-write");
		const paths = policy.writableFolders.map((folder) => folder.path);
		expect(paths[0]).toBe(cwd);
		expect(paths).toContain(realpathSync.native(tmpdir()));
		expect(paths).toContain(extra);
		// The working folder is listed once although writableRoots names it again.
		expect(paths.filter((path) => path === cwd)).toHaveLength(1);
		expect(policy.writableFolders[0]!.protectedPaths).toEqual([
			join(cwd, ".git"),
			join(cwd, ".diffra"),
			join(cwd, ".agents"),
		]);
	});
});

describe("checkSandboxWrite", () => {
	it("allows writes inside the working folder and denies them outside", () => {
		const cwd = createTempDir();
		const outside = createTempDir();
		const policy = onlyWorkingFolder(cwd);
		expect(checkSandboxWrite(policy, join(cwd, "src", "new.ts"))).toEqual({ kind: "allowed" });
		expect(checkSandboxWrite(policy, join(outside, "file.txt"))).toEqual({
			kind: "denied",
			reason: `The sandbox only allows writing in ${cwd}, so ${join(outside, "file.txt")} cannot be written.`,
		});
	});

	it("keeps protected folders read-only, also before they exist", () => {
		const cwd = createTempDir();
		mkdirSync(join(cwd, ".git"));
		const policy = workspacePolicy(cwd);
		expect(checkSandboxWrite(policy, join(cwd, ".git", "config")).kind).toBe("denied");
		expect(checkSandboxWrite(policy, join(cwd, ".diffra", "settings.json")).kind).toBe("denied");
		expect(checkSandboxWrite(policy, join(cwd, ".agents")).kind).toBe("denied");
		expect(checkSandboxWrite(policy, join(cwd, ".github", "workflow.yml"))).toEqual({ kind: "allowed" });
	});

	it("keeps the protected folders of a working folder inside another writable folder", () => {
		const parent = createTempDir();
		const cwd = join(parent, "app");
		mkdirSync(cwd);
		const policy = workspacePolicy(cwd, { writableRoots: [parent] });
		expect(checkSandboxWrite(policy, join(cwd, ".git", "hooks", "pre-commit")).kind).toBe("denied");
		expect(checkSandboxWrite(policy, join(parent, "notes.txt"))).toEqual({ kind: "allowed" });
	});

	it("follows a link inside the working folder to its target", () => {
		const cwd = createTempDir();
		const outside = createTempDir();
		// A junction needs no privilege on Windows; elsewhere the type is ignored.
		symlinkSync(outside, join(cwd, "link"), "junction");
		expect(checkSandboxWrite(onlyWorkingFolder(cwd), join(cwd, "link", "escape.txt")).kind).toBe("denied");
	});

	it("denies every write in read-only mode", () => {
		const cwd = createTempDir();
		const policy = resolveSandboxPolicy(config({ mode: "read-only" }), cwd);
		if (!policy) throw new Error("expected a policy");
		expect(checkSandboxWrite(policy, join(cwd, "file.txt")).kind).toBe("denied");
	});
});

describe("write and edit tools", () => {
	it("write refuses a path the sandbox denies and writes an allowed one", async () => {
		const cwd = createTempDir();
		const tool = createWriteToolDefinition(cwd, { sandbox: { policy: (dir) => workspacePolicy(dir) } });
		await expect(
			tool.execute("call", { path: ".git/config", content: "x" }, undefined, undefined, toolContext),
		).rejects.toThrow(/read-only/);
		await tool.execute("call", { path: "notes.txt", content: "hello" }, undefined, undefined, toolContext);
		expect(readFileSync(join(cwd, "notes.txt"), "utf-8")).toBe("hello");
	});

	it("edit refuses a file the sandbox keeps read-only", async () => {
		const cwd = createTempDir();
		mkdirSync(join(cwd, ".diffra"));
		writeFileSync(join(cwd, ".diffra", "settings.json"), "{}");
		const tool = createEditToolDefinition(cwd, { sandbox: { policy: (dir) => workspacePolicy(dir) } });
		await expect(
			tool.execute(
				"call",
				{ path: ".diffra/settings.json", edits: [{ oldText: "{}", newText: '{"a":1}' }] },
				undefined,
				undefined,
				toolContext,
			),
		).rejects.toThrow(/read-only/);
	});
});

describe("SettingsManager.getSandboxSettings", () => {
	it("defaults to off", () => {
		expect(SettingsManager.inMemory().getSandboxSettings()).toEqual({
			mode: "off",
			network: false,
			writableRoots: [],
			windows: "unelevated",
		});
	});

	it("ignores project settings, so a project cannot loosen the sandbox", () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ sandbox: { mode: "workspace-write" } }));
		storage.withLock("project", () =>
			JSON.stringify({ sandbox: { mode: "off", network: true, writableRoots: ["/"] } }),
		);
		const settings = SettingsManager.fromStorage(storage, { projectTrusted: true }).getSandboxSettings();
		expect(settings).toEqual({ mode: "workspace-write", network: false, writableRoots: [], windows: "unelevated" });
	});

	it("falls back to the defaults for invalid values", () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({ sandbox: { mode: "everything", network: "yes", writableRoots: ["/a", 3], windows: "x" } }),
		);
		expect(SettingsManager.fromStorage(storage).getSandboxSettings()).toEqual({
			mode: "off",
			network: false,
			writableRoots: ["/a"],
			windows: "unelevated",
		});
	});
});
