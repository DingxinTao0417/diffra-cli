/**
 * Approval modes: how much a session lets tools run without asking. The mode belongs to the session
 * branch, like the model and thinking level; the built-in approval extension enforces it.
 */

import type { SessionEntry } from "./session-manager.ts";

/** `plan` is read-only, `default` asks before edits and commands, `auto-edit` allows edits, `auto` lets a classifier decide, `yolo` allows everything. */
export type ApprovalMode = "plan" | "default" | "auto-edit" | "auto" | "yolo";

/** Every mode, in the order the cycle keybinding steps through them. */
export const APPROVAL_MODES: readonly ApprovalMode[] = ["plan", "default", "auto-edit", "auto", "yolo"];

/** Display name and one-line description of each mode. */
export const APPROVAL_MODE_INFO: Readonly<Record<ApprovalMode, { name: string; description: string }>> = {
	plan: { name: "Plan", description: "Analyze only, do not modify files or execute commands" },
	default: { name: "Ask Permissions", description: "Require approval for file edits or shell commands" },
	"auto-edit": { name: "Auto Edit", description: "Automatically approve file edits" },
	auto: { name: "Auto", description: "LLM classifier auto-approves safe actions, blocks risky ones" },
	yolo: { name: "YOLO", description: "Automatically approve all tools" },
};

/** Custom entry type of approval mode changes in the session file. */
export const APPROVAL_MODE_ENTRY = "diffra.approval-mode";

/** The mode recorded on a branch, with the mode to return to when plan mode ends. */
export type ApprovalModeState = { mode: ApprovalMode; prePlanMode?: ApprovalMode };

/** Whether a value is an approval mode (a trust boundary: settings, flags, and command arguments). */
export function isApprovalMode(value: unknown): value is ApprovalMode {
	return typeof value === "string" && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** The latest approval mode change on `branch`, or undefined when the branch has none. */
export function readApprovalModeState(branch: readonly SessionEntry[]): ApprovalModeState | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "custom" && entry.customType === APPROVAL_MODE_ENTRY) return entry.data as ApprovalModeState;
	}
	return undefined;
}

/** The mode after `mode` in the cycle order. */
export function nextApprovalMode(mode: ApprovalMode): ApprovalMode {
	return APPROVAL_MODES[(APPROVAL_MODES.indexOf(mode) + 1) % APPROVAL_MODES.length];
}
