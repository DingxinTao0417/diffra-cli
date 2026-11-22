/**
 * Escalation: when the sandbox denies a write or a command, the session may ask the user to allow that one action
 * without the sandbox. Commands only tell their denial through their output, so a failed sandboxed command whose
 * output reads like a denial counts as one.
 */

import type { ExtensionContext } from "../extensions/types.ts";
import type { BashOperations } from "../tools/bash.ts";
import { checkSandboxWrite, type SandboxPolicyResolver } from "./policy.ts";

/** An action the sandbox denied. */
export type SandboxEscalationRequest =
	| { kind: "command"; command: string }
	| { kind: "write"; path: string; reason: string };

/** Asks whether a denied action may run without the sandbox; true allows it once. */
export type SandboxEscalation = (
	request: SandboxEscalationRequest,
	ctx: ExtensionContext | undefined,
) => Promise<boolean>;

/** The sandbox of a tool: its policy, and who may allow a denied action. */
export interface SandboxOptions {
	policy: SandboxPolicyResolver;
	escalate?: SandboxEscalation;
}

/** Throw the denial reason unless the sandbox in `cwd` allows writing `path`, or the escalation allows it once. */
export async function enforceSandboxWrite(
	sandbox: SandboxOptions | undefined,
	cwd: string,
	path: string,
	ctx: ExtensionContext | undefined,
): Promise<void> {
	const policy = sandbox?.policy(cwd);
	if (!policy) return;
	const check = checkSandboxWrite(policy, path);
	if (check.kind === "allowed") return;
	if (await sandbox?.escalate?.({ kind: "write", path, reason: check.reason }, ctx)) return;
	throw new Error(check.reason);
}

/**
 * Operations that run commands with `sandboxed` and, when one fails like a sandbox denial and `approve` allows it,
 * run it again with `unsandboxed`. The second run's output follows the first one's.
 */
export function withUnsandboxedRetry(
	sandboxed: BashOperations,
	unsandboxed: BashOperations,
	approve: (command: string) => Promise<boolean>,
): BashOperations {
	return {
		exec: async (command, cwd, options) => {
			let tail = "";
			const first = await sandboxed.exec(command, cwd, {
				...options,
				onData: (data) => {
					tail = (tail + data.toString("utf-8")).slice(-DENIAL_SCAN_CHARS);
					options.onData(data);
				},
			});
			if (
				first.exitCode === null ||
				NEVER_DENIAL_EXIT_CODES.includes(first.exitCode) ||
				!looksLikeSandboxDenial(tail)
			) {
				return first;
			}
			if (!(await approve(command))) {
				options.onData(Buffer.from(`\n${DENIAL_NOTE}\n`));
				return first;
			}
			options.onData(Buffer.from(`\n${RETRY_NOTE}\n`));
			return unsandboxed.exec(command, cwd, options);
		},
	};
}

// Denials show at the end of the output; a bounded tail keeps long outputs from growing this copy.
const DENIAL_SCAN_CHARS = 64 * 1024;

const DENIAL_NOTE =
	"[The sandbox probably blocked this command. Its policy cannot be changed from inside the sandbox.]";
const RETRY_NOTE = "[The sandbox blocked this command. Running it again without the sandbox, as the user allowed.]";

// Success, usage errors, and commands that cannot run: never a denial.
const NEVER_DENIAL_EXIT_CODES = [0, 2, 126, 127];

// What macOS, Linux, Windows, and PowerShell print when a write or connection is refused. SEC_E_NO_CREDENTIALS is
// how Windows' own TLS refuses the Windows sandbox's token, as in curl.exe's HTTPS requests.
const DENIAL_WORDS = [
	"operation not permitted",
	"permission denied",
	"read-only file system",
	"access is denied",
	"access to the path",
	"unauthorizedaccessexception",
	"sec_e_no_credentials",
	"sandbox",
];

function looksLikeSandboxDenial(output: string): boolean {
	const lower = output.toLowerCase();
	return DENIAL_WORDS.some((word) => lower.includes(word));
}
