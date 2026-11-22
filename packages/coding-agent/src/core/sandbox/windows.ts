/**
 * Windows sandbox backend: runs a command through `diffra-sandbox.exe`, the native helper that applies the policy.
 * The unelevated backend starts the command with a write-restricted token; the elevated backend starts it as a
 * dedicated sandbox user that diffra creates once with administrator rights.
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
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

/** Wrap `launch`, which starts in `cwd`, in `diffra-sandbox.exe run` with the request for `policy`. */
export async function wrapWithWindowsSandbox(
	policy: SandboxPolicy,
	launch: SandboxLaunch,
	cwd: string,
): Promise<SandboxLaunch> {
	// Windows path rules on every platform, so the tests of this check also hold where they run on Linux or macOS.
	if (policy.windowsBackend === "unelevated" && /^(bash|sh)(\.exe)?$/i.test(win32.basename(launch.command))) {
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
	return {
		command: helper,
		args: ["run", "--policy", JSON.stringify(request), "--", launch.command, ...launch.args],
		env: sandboxEnv(policy, launch.env, cwd),
	};
}

function sandboxEnv(policy: SandboxPolicy, env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
	const gitConfig: Array<[key: string, value: string]> = [];
	if (policy.network) {
		// Windows' own TLS (Schannel) refuses every token with restricting SIDs, which both backends use, so git takes
		// the OpenSSL backend that Git for Windows ships. Tools with their own TLS, such as Node and Python, need nothing.
		gitConfig.push(["http.sslBackend", "openssl"]);
	} else if (policy.windowsBackend === "unelevated") {
		// The elevated backend blocks the network for the sandbox user; the unelevated one cannot, so it only points
		// common tools at a closed port so they fail fast.
		env = { ...env, ...OFFLINE_ENV };
	}
	// The elevated backend runs git as the sandbox user, and git refuses repositories that another user owns.
	const repository = policy.windowsBackend === "elevated" ? findRepositoryRoot(cwd) : undefined;
	if (repository) gitConfig.push(["safe.directory", repository], ["safe.directory", `${repository}/*`]);
	return gitConfig.length > 0 ? withGitConfig(env, gitConfig) : env;
}

// The folder of the repository that contains `cwd`, with forward slashes as git writes it.
function findRepositoryRoot(cwd: string): string | undefined {
	let folder = realpathSync.native(cwd);
	while (!existsSync(join(folder, ".git"))) {
		const parent = dirname(folder);
		if (parent === folder) return undefined;
		folder = parent;
	}
	return folder.replaceAll("\\", "/");
}

// Add entries through GIT_CONFIG_COUNT/KEY/VALUE, after those the environment already has. Git reads them above
// every config file.
function withGitConfig(env: NodeJS.ProcessEnv, entries: Array<[key: string, value: string]>): NodeJS.ProcessEnv {
	const result = { ...env };
	let count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10) || 0;
	for (const [key, value] of entries) {
		result[`GIT_CONFIG_KEY_${count}`] = key;
		result[`GIT_CONFIG_VALUE_${count}`] = value;
		count++;
	}
	result.GIT_CONFIG_COUNT = String(count);
	return result;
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
