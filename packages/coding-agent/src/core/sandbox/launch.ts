/** Starts sandboxed commands: wraps a process launch in the sandbox backend of the current platform. */

import type { SandboxPolicy } from "./policy.ts";
import { wrapWithSeatbelt } from "./seatbelt.ts";
import { wrapWithWindowsSandbox } from "./windows.ts";

/** A process to start: the executable, its arguments, and its environment. */
export interface SandboxLaunch {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

/**
 * Wrap `launch`, which starts in `cwd`, so the process runs under `policy`. Rejects when this platform has no
 * sandbox backend.
 */
export async function wrapForSandbox(
	policy: SandboxPolicy,
	launch: SandboxLaunch,
	cwd: string,
): Promise<SandboxLaunch> {
	switch (process.platform) {
		case "darwin":
			return wrapWithSeatbelt(policy, launch);
		case "win32":
			return wrapWithWindowsSandbox(policy, launch, cwd);
		default:
			throw new Error(
				`The sandbox is not available on ${process.platform}. Set sandbox.mode to "off" in your user settings to run commands without it.`,
			);
	}
}
