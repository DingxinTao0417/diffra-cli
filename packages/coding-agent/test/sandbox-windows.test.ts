import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getModel } from "@diffra-ai/ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentDir } from "../src/config.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import type { SandboxPolicy } from "../src/core/sandbox/policy.ts";
import {
	sandboxReplacesBashWithPowerShell,
	type WindowsSandboxRequest,
	wrapWithWindowsSandbox,
} from "../src/core/sandbox/windows.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.ts";

const workspacePolicy: SandboxPolicy = {
	kind: "workspace-write",
	network: false,
	windowsBackend: "unelevated",
	writableFolders: [{ path: "C:\\work\\app", protectedPaths: ["C:\\work\\app\\.git"] }],
};

// The tools under test read only `cwd` from their context, and fall back to their own folder without it.
const toolContext = {} as ExtensionToolContext;

const originalHelper = process.env.DIFFRA_SANDBOX_HELPER;
const originalPlatform = process.platform;
const tempDirs: string[] = [];

afterEach(() => {
	if (originalHelper === undefined) delete process.env.DIFFRA_SANDBOX_HELPER;
	else process.env.DIFFRA_SANDBOX_HELPER = originalHelper;
	Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempDir(name: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `diffra-sandbox-${name}-`)));
	tempDirs.push(dir);
	return dir;
}

describe("wrapWithWindowsSandbox", () => {
	beforeEach(() => {
		process.env.DIFFRA_SANDBOX_HELPER = "C:\\tools\\diffra-sandbox.exe";
	});

	it("runs the program through the helper with the policy as version 1 JSON", async () => {
		const launch = await wrapWithWindowsSandbox(
			workspacePolicy,
			{ command: "powershell.exe", args: ["-NoProfile", "-Command", "ls"], env: { PATH: "C:\\Windows" } },
			"C:\\work\\app",
		);
		expect(launch.command).toBe("C:\\tools\\diffra-sandbox.exe");
		expect(launch.args.slice(0, 2)).toEqual(["run", "--policy"]);
		expect(launch.args.slice(3)).toEqual(["--", "powershell.exe", "-NoProfile", "-Command", "ls"]);
		const request = JSON.parse(launch.args[2]!) as WindowsSandboxRequest;
		expect(request).toEqual({
			version: 1,
			backend: "unelevated",
			mode: "workspace-write",
			network: false,
			writableFolders: workspacePolicy.kind === "workspace-write" ? workspacePolicy.writableFolders : [],
			stateDir: join(getAgentDir(), "sandbox"),
		});
	});

	it("points common tools at a closed proxy only when the unelevated backend runs without network", async () => {
		const cwd = createTempDir("no-repository");
		const launch = { command: "powershell.exe", args: [], env: { HTTP_PROXY: "http://proxy:8080" } };
		const offline = await wrapWithWindowsSandbox(workspacePolicy, launch, cwd);
		expect(offline.env).toMatchObject({ HTTP_PROXY: "http://127.0.0.1:9", NPM_CONFIG_OFFLINE: "true" });
		const elevated = await wrapWithWindowsSandbox({ ...workspacePolicy, windowsBackend: "elevated" }, launch, cwd);
		expect(elevated.env).toEqual(launch.env);
	});

	it("makes git use OpenSSL when the network is allowed, after the caller's git config", async () => {
		const env = {
			HTTP_PROXY: "http://proxy:8080",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "a.b",
			GIT_CONFIG_VALUE_0: "c",
		};
		const online = await wrapWithWindowsSandbox(
			{ ...workspacePolicy, network: true },
			{ command: "powershell.exe", args: [], env },
			"C:\\work\\app",
		);
		expect(online.env).toEqual({
			...env,
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_1: "http.sslBackend",
			GIT_CONFIG_VALUE_1: "openssl",
		});
	});

	it("marks the repository of the working folder safe for git under the elevated backend only", async () => {
		const repository = createTempDir("repository");
		mkdirSync(join(repository, ".git"));
		const cwd = join(repository, "src", "lib");
		mkdirSync(cwd, { recursive: true });
		const launch = { command: "powershell.exe", args: [], env: {} };
		const elevated = await wrapWithWindowsSandbox({ ...workspacePolicy, windowsBackend: "elevated" }, launch, cwd);
		const gitPath = repository.replaceAll("\\", "/");
		expect(elevated.env).toEqual({
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "safe.directory",
			GIT_CONFIG_VALUE_0: gitPath,
			GIT_CONFIG_KEY_1: "safe.directory",
			GIT_CONFIG_VALUE_1: `${gitPath}/*`,
		});
		const unelevated = await wrapWithWindowsSandbox({ ...workspacePolicy, network: true }, launch, cwd);
		expect(unelevated.env).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.sslBackend" });
	});

	it("refuses Git Bash under the unelevated backend instead of running it unsandboxed", async () => {
		const bash = { command: "D:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "ls"], env: {} };
		await expect(wrapWithWindowsSandbox(workspacePolicy, bash, "C:\\work\\app")).rejects.toThrow(
			/Git Bash cannot run/,
		);
	});
});

describe("sandboxReplacesBashWithPowerShell", () => {
	const config = { mode: "workspace-write", network: false, writableRoots: [], windows: "unelevated" } as const;

	it("replaces bash only on Windows, with the sandbox on and the unelevated backend", () => {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		expect(sandboxReplacesBashWithPowerShell(config)).toBe(true);
		expect(sandboxReplacesBashWithPowerShell({ ...config, mode: "off" })).toBe(false);
		expect(sandboxReplacesBashWithPowerShell({ ...config, windows: "elevated" })).toBe(false);
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
		expect(sandboxReplacesBashWithPowerShell(config)).toBe(false);
	});
});

// A real session and the built helper: run `cargo build --release` in native/windows-sandbox first.
const builtHelper = resolve(__dirname, "../../../native/windows-sandbox/target/release/diffra-sandbox.exe");

describe.runIf(process.platform === "win32" && existsSync(builtHelper))("Windows sandbox with the built helper", () => {
	it("starts sessions with the powershell tool instead of bash while the sandbox is on", async () => {
		const cwd = createTempDir("session");
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir);
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ sandbox: { mode: "workspace-write" } }));
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
			settingsManager: SettingsManager.fromStorage(storage),
			sessionManager: SessionManager.inMemory(),
		});
		const names = session.agent.state.tools.map((tool) => tool.name);
		expect(names).toContain("powershell");
		expect(names).not.toContain("bash");
		session.dispose();
	});

	it("lets the powershell tool write in the working folder and stops it outside", async () => {
		process.env.DIFFRA_SANDBOX_HELPER = builtHelper;
		const cwd = createTempDir("tool");
		const outside = createTempDir("outside");
		const policy: SandboxPolicy = {
			kind: "workspace-write",
			network: false,
			windowsBackend: "unelevated",
			writableFolders: [{ path: cwd, protectedPaths: [join(cwd, ".git")] }],
		};
		const tool = createPowerShellToolDefinition(cwd, {
			sandbox: { policy: () => policy },
			exposeSessionEnvironment: false,
		});
		await tool.execute("call", { command: "Set-Content inside.txt ok" }, undefined, undefined, toolContext);
		expect(readFileSync(join(cwd, "inside.txt"), "utf-8").trim()).toBe("ok");
		const escapeTarget = join(outside, "escape.txt");
		const result = await tool.execute(
			"call",
			{ command: `Set-Content '${escapeTarget}' no` },
			undefined,
			undefined,
			toolContext,
		);
		expect(result.isError).toBe(true);
		expect(existsSync(escapeTarget)).toBe(false);
	});
});
