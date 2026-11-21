/**
 * Sandbox policy: which folders the sandboxed shell tools and the write and edit tools may change, resolved from
 * the sandbox settings for one working folder. The platform backends enforce it for commands; the write and edit
 * tools check it themselves because they run inside the diffra process.
 */

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getPathComparisonKey, isPathWithin, resolvePath } from "../../utils/paths.ts";
import type { SandboxMode, WindowsSandboxBackend } from "../settings-schema.ts";

/** Sandbox settings with defaults applied. */
export interface SandboxConfig {
	mode: SandboxMode;
	network: boolean;
	writableRoots: readonly string[];
	windows: WindowsSandboxBackend;
}

/**
 * Folders that stay read-only inside every writable folder, also before they exist: git metadata, whose hooks
 * run unsandboxed on the user's next git command, and the agent's own configuration.
 */
export const PROTECTED_FOLDER_NAMES = [".git", ".diffra", ".agents"] as const;

/** A folder sandboxed writes may change, except its protected folders. */
export interface WritableFolder {
	/** Canonical absolute path. */
	path: string;
	/** Canonical paths of the protected folders directly inside `path`. */
	protectedPaths: string[];
}

/** What the sandbox allows, and which Windows backend enforces it there. A sandbox that is off has no policy. */
export type SandboxPolicy =
	| { kind: "read-only"; network: boolean; windowsBackend: WindowsSandboxBackend }
	| {
			kind: "workspace-write";
			network: boolean;
			writableFolders: WritableFolder[];
			windowsBackend: WindowsSandboxBackend;
	  };

/** Resolves the sandbox policy for a tool call in `cwd`; undefined while the sandbox is off. */
export type SandboxPolicyResolver = (cwd: string) => SandboxPolicy | undefined;

/** Result of checking one write against a policy. */
export type SandboxWriteCheck = { kind: "allowed" } | { kind: "denied"; reason: string };

/** Resolve `config` for the working folder `cwd`. */
export function resolveSandboxPolicy(config: SandboxConfig, cwd: string): SandboxPolicy | undefined {
	switch (config.mode) {
		case "off":
			return undefined;
		case "read-only":
			return { kind: "read-only", network: config.network, windowsBackend: config.windows };
		case "workspace-write":
			return {
				kind: "workspace-write",
				network: config.network,
				writableFolders: getWritableFolders(config, cwd),
				windowsBackend: config.windows,
			};
	}
}

function getWritableFolders(config: SandboxConfig, cwd: string): WritableFolder[] {
	const folders: WritableFolder[] = [];
	const seen = new Set<string>();
	for (const path of [cwd, ...getTempFolders(), ...config.writableRoots.map((root) => resolvePath(root))]) {
		const canonical = canonicalizeTarget(path);
		const key = getPathComparisonKey(canonical);
		if (seen.has(key)) continue;
		seen.add(key);
		folders.push({ path: canonical, protectedPaths: PROTECTED_FOLDER_NAMES.map((name) => join(canonical, name)) });
	}
	return folders;
}

// Commands keep working when compilers and package managers can write their scratch files. `/tmp` is listed apart
// from `TMPDIR` because macOS points `TMPDIR` at a per-user folder while many tools write to `/tmp` directly.
function getTempFolders(): string[] {
	return process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"];
}

/** Check whether `policy` allows writing the absolute path `path`, following symlinks of its existing part. */
export function checkSandboxWrite(policy: SandboxPolicy, path: string): SandboxWriteCheck {
	if (policy.kind === "read-only") {
		return { kind: "denied", reason: `The sandbox is read-only, so ${path} cannot be written.` };
	}
	const target = canonicalizeTarget(path);
	if (!policy.writableFolders.some((folder) => isPathWithin(folder.path, target))) {
		const folders = policy.writableFolders.map((folder) => folder.path).join(", ");
		return {
			kind: "denied",
			reason: `The sandbox only allows writing in ${folders}, so ${path} cannot be written.`,
		};
	}
	// Every protected folder counts, also one inside another writable folder: with `~/work` writable and the
	// working folder `~/work/app`, `~/work/app/.git` stays read-only.
	const protectedPath = policy.writableFolders
		.flatMap((folder) => folder.protectedPaths)
		.find((candidate) => isPathWithin(candidate, target));
	if (protectedPath) {
		return {
			kind: "denied",
			reason: `The sandbox keeps ${protectedPath} read-only, so ${path} cannot be written.`,
		};
	}
	return { kind: "allowed" };
}

/**
 * Canonical form of a path that may not exist yet: the real path of its deepest existing ancestor, followed by
 * the missing names. Resolving only the full path would let a new file under a symlinked folder escape the check.
 */
function canonicalizeTarget(path: string): string {
	const missing: string[] = [];
	let existing = path;
	for (;;) {
		try {
			const real = realpathSync.native(existing);
			return missing.length === 0 ? real : join(real, ...missing.reverse());
		} catch {
			const parent = dirname(existing);
			if (parent === existing) return path;
			missing.push(basename(existing));
			existing = parent;
		}
	}
}
