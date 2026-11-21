/**
 * `diffra sandbox setup|uninstall|status`: shows the sandbox settings and installs or removes the elevated Windows
 * sandbox, whose setup runs in diffra-sandbox.exe because it needs administrator rights and Windows APIs.
 */

import { spawn } from "node:child_process";
import chalk from "chalk";
import type { SandboxConfig } from "../core/sandbox/policy.ts";
import { getWindowsSandboxStateDir } from "../core/sandbox/windows.ts";
import { ensureSandboxHelper } from "../utils/tools-manager.ts";

const USAGE = "Usage: diffra sandbox <setup|uninstall|status>";

/** Run `diffra sandbox` with the arguments after `sandbox`; returns the exit code. */
export async function runSandboxCommand(args: string[], config: SandboxConfig): Promise<number> {
	const [command] = args;
	if (args.length !== 1 || (command !== "setup" && command !== "uninstall" && command !== "status")) {
		console.error(USAGE);
		return 1;
	}
	if (command === "status") printSettings(config);
	if (process.platform !== "win32") {
		if (command !== "status") {
			console.log(
				process.platform === "darwin"
					? "macOS needs no setup: the sandbox uses the system's Seatbelt."
					: `The sandbox is not available on ${process.platform}.`,
			);
		}
		return 0;
	}
	try {
		const helper = await ensureSandboxHelper();
		return await runHelper(helper, [command, "--state-dir", getWindowsSandboxStateDir()]);
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		return 1;
	}
}

function printSettings(config: SandboxConfig): void {
	console.log(`Mode: ${config.mode}`);
	console.log(`Network: ${config.network ? "allowed" : "blocked"}`);
	if (config.writableRoots.length > 0) console.log(`More writable folders: ${config.writableRoots.join(", ")}`);
	if (process.platform === "win32") console.log(`Windows backend: ${config.windows}`);
}

// The helper prints its own progress, and the UAC prompt of setup appears on the desktop.
function runHelper(helper: string, args: string[]): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(helper, args, { stdio: "inherit", windowsHide: true });
		child.once("error", reject);
		child.once("exit", (code) => resolve(code ?? 1));
	});
}
