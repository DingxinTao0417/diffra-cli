import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getShellConfig } from "../src/utils/shell.ts";

const { accessSyncMock, spawnSyncMock } = vi.hoisted(() => ({
	accessSyncMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: accessSyncMock,
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	accessSyncMock.mockReset();
	spawnSyncMock.mockReset();
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
});

// #9490: identify legacy WSL launchers under the actual Windows directory.
describe("legacy WSL bash detection", () => {
	it.each([
		["D:\\WinNT\\", "d:/WINNT/System32/BASH.EXE", true],
		["D:\\WinNT", "D:\\WinNT\\Sysnative\\bash.exe", true],
		[undefined, "E:\\Windows\\System32\\bash.exe", true],
		["D:\\WinNT", "D:\\Git\\bin\\bash.exe", false],
		["D:\\WinNT", "E:\\Windows\\System32\\bash.exe", false],
		["WinNT", "C:\\Windows\\System32\\bash.exe", false],
	] as const)("resolves %j / %j to stdin=%j", (systemRoot, shell, stdin) => {
		vi.stubEnv("SystemRoot", systemRoot);

		expect(getShellConfig(shell)).toEqual(
			stdin ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] },
		);
	});
});

// Git for Windows installed outside %ProgramFiles% (for example on another drive) puts only its cmd
// directory on PATH, so the first bash.exe on PATH can be the WSL Store alias, which hangs and fails
// when WSL is not set up.
describe("Git Bash beside git.exe on PATH", () => {
	const storeBash = "C:\\Users\\test\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";

	beforeEach(() => {
		vi.stubEnv("ProgramFiles", "C:\\Program Files");
		vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
	});

	// `where` finds the files in `onPath` by name; all of them and `otherFiles` exist.
	function stubWindows(onPath: string[], otherFiles: string[]) {
		const existing = [...onPath, ...otherFiles];
		accessSyncMock.mockImplementation((path: string) => {
			if (!existing.includes(path)) throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});
		spawnSyncMock.mockImplementation((_command: string, [executable]: string[]) => {
			const match = onPath.find((path) => win32.basename(path) === executable);
			return match ? { status: 0, stdout: `${match}\r\n` } : { status: 1, stdout: "" };
		});
	}

	it.each(["cmd", "bin"])("prefers it over bash.exe on PATH when git.exe is in <root>\\%s", (directory) => {
		const gitBash = "D:\\Program Files\\Git\\bin\\bash.exe";
		stubWindows([`D:\\Program Files\\Git\\${directory}\\git.exe`, storeBash], [gitBash]);

		expect(getShellConfig()).toEqual({ shell: gitBash, args: ["-c"] });
	});

	it("falls back to bash.exe on PATH when git.exe has no Git Bash beside it", () => {
		stubWindows(["C:\\Users\\test\\scoop\\shims\\git.exe", storeBash], []);

		expect(getShellConfig()).toEqual({ shell: storeBash, args: ["-c"] });
	});

	it("lists the Git Bash beside git.exe among the searched locations when no bash is found", () => {
		stubWindows(["C:\\Users\\test\\scoop\\shims\\git.exe"], []);

		expect(() => getShellConfig()).toThrow("  C:\\Users\\test\\scoop\\bin\\bash.exe");
	});
});
