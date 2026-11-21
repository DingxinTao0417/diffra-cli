/**
 * Combining the results of the hooks one event ran. A block from any hook blocks; the strictest
 * permission decision wins; context from every hook is kept; the last message wins.
 */

import type { HookEventName } from "./config.ts";
import type { HookResult } from "./runner.ts";

/** The combined outcome of an event's hooks. */
export interface HookVerdict {
	/** A hook blocked (decision block or deny, or exit code 2). */
	blocked: boolean;
	/** `continue: false` from a hook: stop. */
	stop: boolean;
	/** The reason of the block or stop. */
	reason: string | undefined;
	/** PreToolUse: the strictest permission decision. */
	permission: "allow" | "ask" | "deny" | undefined;
	/** PreToolUse: the replacement tool input of the last hook that gave one. */
	updatedInput: Record<string, unknown> | undefined;
	/** Context for the model, from every hook, with `<` and `>` escaped. */
	additionalContext: string | undefined;
	systemMessage: string | undefined;
	suppressOutput: boolean;
	/** SessionStart and FileChanged: the last valid list of absolute paths to watch. */
	watchPaths: string[] | undefined;
	/** Errors of hooks that failed; they never block. */
	errors: string[];
}

const PERMISSION_RANK = { allow: 1, ask: 2, deny: 3 } as const;

/** Combine `results` in configuration order. */
export function aggregate(event: HookEventName, results: readonly HookResult[]): HookVerdict {
	const verdict: HookVerdict = {
		blocked: false,
		stop: false,
		reason: undefined,
		permission: undefined,
		updatedInput: undefined,
		additionalContext: undefined,
		systemMessage: undefined,
		suppressOutput: false,
		watchPaths: undefined,
		errors: [],
	};
	const reasons: string[] = [];
	const contexts: string[] = [];
	const permissionReasons: string[] = [];
	for (const result of results) {
		if (result.kind === "error")
			verdict.errors.push(`${result.hook.name ?? describeHook(result)}: ${result.message}`);
		const output = result.output;
		if (!output) continue;
		const specific = output.hookSpecificOutput;
		if (output.decision === "block" || output.decision === "deny") {
			verdict.blocked = true;
			if (output.reason) reasons.push(output.reason);
		}
		if (output.continue === false) {
			verdict.stop = true;
			verdict.reason = output.stopReason ?? output.reason ?? verdict.reason;
		}
		if (typeof specific?.additionalContext === "string" && specific.additionalContext)
			contexts.push(specific.additionalContext);
		if (output.systemMessage !== undefined) verdict.systemMessage = output.systemMessage;
		if (output.suppressOutput !== undefined) verdict.suppressOutput = output.suppressOutput;
		if (event === "PreToolUse") applyPermission(verdict, result, permissionReasons);
		if (result.kind === "success" && Array.isArray(specific?.watchPaths)) {
			const paths = specific.watchPaths;
			if (paths.every((path): path is string => typeof path === "string" && isAbsolutePath(path)))
				verdict.watchPaths = paths;
		}
	}
	if (verdict.blocked && !verdict.stop) verdict.reason = reasons.join("\n") || undefined;
	if (verdict.permission === "deny" || verdict.permission === "ask") {
		verdict.reason = permissionReasons.join("\n") || verdict.reason;
	}
	if (contexts.length > 0) verdict.additionalContext = contexts.join("\n").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return verdict;
}

function applyPermission(verdict: HookVerdict, result: HookResult, reasons: string[]): void {
	const output = result.output;
	if (!output) return;
	const specific = output.hookSpecificOutput;
	const decision =
		specific?.permissionDecision ??
		(output.decision === "block" || output.decision === "deny"
			? "deny"
			: output.decision === "ask"
				? "ask"
				: output.decision === "allow" || output.decision === "approve"
					? "allow"
					: undefined);
	if (decision !== undefined) {
		const reason = specific?.permissionDecisionReason ?? output.reason;
		if (verdict.permission === undefined || PERMISSION_RANK[decision] > PERMISSION_RANK[verdict.permission]) {
			verdict.permission = decision;
			reasons.length = 0;
		}
		if (decision === verdict.permission && reason) reasons.push(reason);
	}
	if (specific?.updatedInput !== undefined) {
		const input = specific.updatedInput;
		verdict.updatedInput =
			typeof input === "object" && input !== null && !Array.isArray(input)
				? (input as Record<string, unknown>)
				: undefined;
		if (verdict.updatedInput === undefined) verdict.errors.push("A hook returned updatedInput that is not an object");
	}
	if (verdict.permission === "deny") verdict.blocked = true;
}

function describeHook(result: HookResult): string {
	const hook = result.hook;
	return hook.type === "command" ? hook.command : hook.type === "http" ? hook.url : "prompt hook";
}

function isAbsolutePath(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}
