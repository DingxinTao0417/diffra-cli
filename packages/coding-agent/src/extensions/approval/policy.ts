/**
 * What an approval mode does with one tool call: allow it, block it, ask the user, or ask the
 * auto-mode classifier. Decisions are pure; the extension carries them out.
 */

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ApprovalMode } from "../../core/approval-mode.ts";
import type { ApprovalCause, ApprovalRemember } from "../../core/decisions.ts";
import { classifyShellCommand, commandRoots } from "./shell-safety.ts";

export const EXIT_PLAN_MODE_TOOL_NAME = "exit_plan_mode";

/** A tool call as the policy sees it. */
export interface PolicyCall {
	toolName: string;
	input: Record<string, unknown>;
	/** From the tool's annotations: it does not change its environment. */
	readOnlyHint: boolean;
	/** From the tool's annotations: it reaches the web or other external systems. */
	openWorldHint: boolean;
}

/** Approvals the user granted for the rest of the session; `edits` allows edits without changing the mode. */
export interface SessionApprovals {
	tools: Set<string>;
	shellRoots: Set<string>;
	edits: boolean;
}

export type ApprovalDecision =
	| { kind: "allow" }
	| { kind: "block"; reason: string }
	| { kind: "ask"; title: string; cause: ApprovalCause; remember: ApprovalRemember | undefined }
	| { kind: "classify" };

/** Tools that only read local state; they never need approval. */
const LOCAL_READ_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"todo_write",
	"tool_search",
	"codemode",
	"task_stop",
	"bash_output",
]);
/** Tools that run other tools; each call they make is checked on its own, so only auto mode reviews them. */
const ORCHESTRATING_TOOLS = new Set(["agent"]);
/** Read-only tools that reach the web; plan mode allows them, the asking modes ask first. */
const WEB_READ_TOOLS = new Set(["web_fetch", "web_search"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export const PLAN_WRITE_BLOCK_MESSAGE =
	"Plan mode blocked this shell command because it was classified as state-modifying. Do not retry it through wrappers or obfuscation; continue read-only investigation and include the action in the plan.";
export const PLAN_NO_APPROVAL_MESSAGE =
	"Plan mode could not determine whether this shell command is read-only, and no approval surface is available. The command was not run; Plan mode remains active.";

/** Decide what `mode` does with `call`. `classifyAllShell` sends read-only commands to the auto classifier too. */
export function decide(
	mode: ApprovalMode,
	call: PolicyCall,
	approvals: SessionApprovals,
	options: { cwd: string; classifyAllShell: boolean },
): ApprovalDecision {
	if (mode === "yolo" || call.toolName === EXIT_PLAN_MODE_TOOL_NAME) return { kind: "allow" };
	const localRead = LOCAL_READ_TOOLS.has(call.toolName) || (call.readOnlyHint && !call.openWorldHint);
	if (localRead) return { kind: "allow" };
	if (ORCHESTRATING_TOOLS.has(call.toolName)) return mode === "auto" ? { kind: "classify" } : { kind: "allow" };
	const webRead = WEB_READ_TOOLS.has(call.toolName) || call.readOnlyHint;

	if (mode === "plan") {
		if (webRead) return { kind: "allow" };
		if (SHELL_TOOLS.has(call.toolName)) {
			const command = String(call.input.command ?? "");
			const safety = classifyShellCommand(command);
			if (safety === "read-only") return { kind: "allow" };
			if (safety === "state-modifying") return { kind: "block", reason: PLAN_WRITE_BLOCK_MESSAGE };
			return {
				kind: "ask",
				title: `Plan mode: run this command once?\n\n  ${command}`,
				cause: { kind: "plan-mode" },
				remember: undefined,
			};
		}
		return {
			kind: "block",
			reason: `Tool blocked by plan mode: "${call.toolName}" is not a read-only tool. Only read-only tools (read, grep, find, ls, web_fetch, etc.) are allowed in plan mode. Do NOT retry this tool. Pivot to read-only alternatives to gather the information you need, then call ${EXIT_PLAN_MODE_TOOL_NAME} with a plan that covers this tool's purpose.`,
		};
	}

	if (EDIT_TOOLS.has(call.toolName)) {
		if (mode === "auto-edit" || approvals.edits) return { kind: "allow" };
		if (mode === "auto") return isWorkspaceEdit(call.input, options.cwd) ? { kind: "allow" } : { kind: "classify" };
		return {
			kind: "ask",
			title: `Allow ${call.toolName}: ${String(call.input.path ?? "")}?`,
			cause: { kind: "mode", mode },
			remember: { kind: "edits" },
		};
	}

	if (SHELL_TOOLS.has(call.toolName)) {
		const command = String(call.input.command ?? "");
		const roots = commandRoots(command);
		if (roots.length > 0 && roots.every((root) => approvals.shellRoots.has(root))) return { kind: "allow" };
		if (mode === "auto") {
			return classifyShellCommand(command) === "read-only" && !options.classifyAllShell
				? { kind: "allow" }
				: { kind: "classify" };
		}
		return {
			kind: "ask",
			title: `Allow ${call.toolName}?\n\n  ${command}`,
			cause: { kind: "mode", mode },
			remember: { kind: "shell", roots },
		};
	}

	if (approvals.tools.has(call.toolName)) return { kind: "allow" };
	if (mode === "auto") return { kind: "classify" };
	return {
		kind: "ask",
		title: `Allow ${call.toolName}?\n\n  ${summarizeInput(call.input)}`,
		cause: { kind: "mode", mode },
		remember: { kind: "tool", name: call.toolName },
	};
}

/**
 * Paths that configure the agent or persist across sessions. Auto mode sends edits to them to the
 * classifier even inside the workspace.
 */
const PROTECTED_PATHS = [
	/^\.diffra(\/|$)/,
	/^\.git(\/|$)/,
	/^\.husky(\/|$)/,
	/^\.github\/workflows(\/|$)/,
	/(^|\/)AGENTS\.md$/,
	/(^|\/)CLAUDE\.md$/,
	/^\.mcp\.json$/,
	/^package\.json$/,
	/^\.npmrc$/,
	/^Makefile$/,
];

/** Whether an edit or write targets a non-protected path inside `cwd`, after resolving symlinks. */
export function isWorkspaceEdit(input: Record<string, unknown>, cwd: string): boolean {
	const path = String(input.path ?? "");
	if (!path) return false;
	const target = realPathOf(resolve(cwd, path));
	const root = realPathOf(cwd);
	const inside = relative(root, target);
	if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return false;
	const normalized = inside.replaceAll("\\", "/");
	return !PROTECTED_PATHS.some((pattern) => pattern.test(normalized));
}

/** The real path, resolving the nearest existing ancestor for paths that do not exist yet. */
function realPathOf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		if (parent === path) return path;
		return resolve(realPathOf(parent), relative(parent, path));
	}
}

function summarizeInput(input: Record<string, unknown>): string {
	const text = JSON.stringify(input) ?? "";
	return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
