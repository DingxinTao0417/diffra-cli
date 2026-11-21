import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import type * as Os from "node:os";
import { mkdirSync, writeFileSync } from "fs";
import { arch, platform } from "os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureTool, type ToolStatus } from "../src/utils/tools-manager.ts";

const originalOffline = process.env.DIFFRA_OFFLINE;

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		existsSync: vi.fn(() => false),
		mkdirSync: vi.fn(),
		writeFileSync: vi.fn(),
	};
});

vi.mock("os", async (importOriginal) => {
	const actual = await importOriginal<typeof Os>();
	return {
		...actual,
		arch: vi.fn(() => "x64"),
		platform: vi.fn(() => "linux"),
	};
});

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	return {
		...actual,
		spawnSync: vi.fn(() => ({ error: new Error("not found") })),
	};
});

afterEach(() => {
	if (originalOffline === undefined) delete process.env.DIFFRA_OFFLINE;
	else process.env.DIFFRA_OFFLINE = originalOffline;
	vi.unstubAllGlobals();
	vi.mocked(arch).mockReturnValue("x64");
	vi.mocked(platform).mockReturnValue("linux");
});

describe("ensureTool", () => {
	it("reports status through a callback without writing to the console", async () => {
		process.env.DIFFRA_OFFLINE = "1";
		const statuses: ToolStatus[] = [];
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toEqual([
			{
				type: "warning",
				message: "fd not found. Offline mode enabled, skipping download.",
			},
		]);
		expect(consoleLog).not.toHaveBeenCalled();
		consoleLog.mockRestore();
	});

	it("surfaces the error cause chain when a download fails", async () => {
		delete process.env.DIFFRA_OFFLINE;
		const cause = new Error("connect ETIMEDOUT 140.82.113.3:443");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("fetch failed", { cause });
			}),
		);
		const statuses: ToolStatus[] = [];

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toEqual([
			{ type: "info", message: "fd not found. Downloading..." },
			{
				type: "warning",
				message: "Failed to download fd: fetch failed: connect ETIMEDOUT 140.82.113.3:443",
			},
		]);
	});

	it("rejects an archive whose SHA-256 does not match the pinned hash before writing it", async () => {
		delete process.env.DIFFRA_OFFLINE;
		const fetchMock = vi.fn(async () => new Response("not the fd release archive"));
		vi.stubGlobal("fetch", fetchMock);
		const statuses: ToolStatus[] = [];

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledWith(
			"https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz",
			expect.anything(),
		);
		expect(statuses).toEqual([
			{ type: "info", message: "fd not found. Downloading..." },
			{
				type: "warning",
				message:
					"Failed to download fd: Checksum mismatch for fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz: expected 7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694, got aa4c5a68952e57f095b6cd3f8ff834dda51334d93f50fecb7cc2d49d9762a899",
			},
		]);
		expect(mkdirSync).not.toHaveBeenCalled();
		expect(writeFileSync).not.toHaveBeenCalled();
	});

	// #11209: ARM32 previously fell back to x86-64 release archives.
	it.each(["arm", "ia32"])("does not download x86-64 binaries on %s", async (architecture) => {
		delete process.env.DIFFRA_OFFLINE;
		vi.mocked(arch).mockReturnValue(architecture as NodeJS.Architecture);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const statuses: ToolStatus[] = [];

		const result = await ensureTool("rg", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(statuses).toEqual([
			{
				type: "warning",
				message: `ripgrep not found. Automatic download is not supported on linux/${architecture}. Install ripgrep with your system package manager.`,
			},
		]);
	});
});
