/**
 * Windows sandbox backend: runs a command through `diffra-sandbox.exe`, the native helper that applies the policy.
 * The unelevated backend starts the command with a write-restricted token; the elevated backend starts it as a
 * dedicated sandbox user that diffra creates once with administrator rights.
 */

import { basename, join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { ensureSandboxHelper } from "../../utils/tools-manager.ts";
import type { SandboxLaunch } from "./launch.ts";
import type { SandboxConfig, SandboxPolicy } from "./policy.ts";

/** What `diffra-sandbox.exe run` reads from its `--policy` argument. Version 1. */
export interface WindowsSandboxRequest {
	version: 1;
	backend: SandboxPolicy["windowsBackend"];
	mode: SandboxPolicy["kind"];
	network: boolean;
	writableFolders: Array<{ path: string; protectedPaths: string[] }>;
	/** Folder where the helper keeps its state, such as the security identifiers it created. */
	stateDir: string;
}

/** Folder of the sandbox helper's state. */
export function getWindowsSandboxStateDir(): string {
	return join(getAgentDir(), "sandbox");
}

/**
 * Whether the powershell tool stands in for the bash tool: on Windows, Git Bash cannot start under the unelevated
 * sandbox, because its runtime must write a shared memory object that the user's other Git Bash processes created.
 */
export function sandboxReplacesBashWithPowerShell(config: SandboxConfig): boolean {
	return process.platform === "win32" && config.mode !== "off" && config.windows === "unelevated";
}

/** Wrap `launch` in `diffra-sandbox.exe run` with the request for `policy`. */
export async function wrapWithWindowsSandbox(policy: SandboxPolicy, launch: SandboxLaunch): Promise<SandboxLaunch> {
	if (policy.windowsBackend === "unelevated" && /^(bash|sh)(\.exe)?$/i.test(basename(launch.command))) {
		throw new Error(
			'Git Bash cannot run under the unelevated Windows sandbox. Use the powershell tool, or set sandbox.windows to "elevated" after running `diffra sandbox setup` as administrator.',
		);
	}
	const helper = await ensureSandboxHelper();
	const request: WindowsSandboxRequest = {
		version: 1,
		backend: policy.windowsBackend,
		mode: policy.kind,
		network: policy.network,
		writableFolders: policy.kind === "workspace-write" ? policy.writableFolders : [],
		stateDir: getWindowsSandboxStateDir(),
	};
	// The elevated backend blocks the network for the sandbox user; the unelevated one cannot, so it only points
	// common tools at a closed port so they fail fast.
	const env = policy.network || policy.windowsBackend === "elevated" ? launch.env : { ...launch.env, ...OFFLINE_ENV };
	return {
		command: helper,
		args: ["run", "--policy", JSON.stringify(request), "--", launch.command, ...launch.args],
		env,
	};
}

const CLOSED_PROXY = "http://127.0.0.1:9";

const OFFLINE_ENV: NodeJS.ProcessEnv = {
	HTTP_PROXY: CLOSED_PROXY,
	HTTPS_PROXY: CLOSED_PROXY,
	ALL_PROXY: CLOSED_PROXY,
	http_proxy: CLOSED_PROXY,
	https_proxy: CLOSED_PROXY,
	all_proxy: CLOSED_PROXY,
	NO_PROXY: "localhost,127.0.0.1,::1",
	no_proxy: "localhost,127.0.0.1,::1",
	GIT_HTTP_PROXY: CLOSED_PROXY,
	GIT_HTTPS_PROXY: CLOSED_PROXY,
	GIT_SSH_COMMAND: "cmd /c exit 1",
	// Local clones and submodules keep working; every network protocol is refused.
	GIT_ALLOW_PROTOCOL: "file",
	NPM_CONFIG_OFFLINE: "true",
	PIP_NO_INDEX: "1",
	PIP_DISABLE_PIP_VERSION_CHECK: "1",
	CARGO_NET_OFFLINE: "true",
};
