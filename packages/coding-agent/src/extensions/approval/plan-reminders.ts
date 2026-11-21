/**
 * Reminders added to model requests: the plan-mode rules on every request while plan mode is on, and
 * one notice after plan mode ends without an approved plan, so the model stops planning.
 */

import { EXIT_PLAN_MODE_TOOL_NAME } from "./policy.ts";

/** The plan-mode rules and planning workflow. */
export const PLAN_MODE_REMINDER = `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits, run tools classified as state-modifying (including changing configs or making commits), or otherwise make changes to the system. A shell command whose safety cannot be determined may run only after the user explicitly approves that exact invocation once, and only when it is necessary for the investigation. This supersedes any other instructions you have received (for example, to make edits).

## Iterative Planning Workflow

You are pair-planning with the user. Explore the code to build context, ask the user questions when you hit decisions you cannot make alone, and refine your plan incrementally.

1. **Explore**: use read-only tools (read, grep, find, ls) to read code. Look for existing functions, utilities, and patterns to reuse.
2. **Capture findings**: integrate what you learn into your evolving understanding as you go.
3. **Ask the user**: when you hit an ambiguity or decision you cannot resolve from code alone, ask in your reply, then continue exploring.

### Planning Principles
- Understand how the relevant pieces fit together before deciding on local edits.
- Design an approach that fits the existing codebase rather than a parallel pattern.
- Reference existing functions and utilities to reuse, with their file paths.
- Include a verification section describing how to test the changes end-to-end.

### When a Tool is Blocked by Plan Mode
- Do NOT retry the blocked tool or repeatedly attempt similar non-read-only tools.
- Do NOT use wrappers, quoting tricks, aliases, or obfuscation to make a blocked write look unknown.
- Do NOT call ${EXIT_PLAN_MODE_TOOL_NAME} just to unblock it; continue gathering context with read-only tools first.

An exact one-off approval for an unknown shell command approves only that invocation. It does not approve the plan, authorize related commands, or exit plan mode.

### When to Converge
Your plan is ready when it covers what to change, which files to modify, what existing code to reuse (with file paths), and how to verify the changes. Present it by calling the ${EXIT_PLAN_MODE_TOOL_NAME} tool, which asks the user to confirm the plan. Do NOT make any file changes or run any tools that modify the system state until the user has confirmed the plan.
</system-reminder>`;

/** The one-time notice after plan mode ends outside an approved `exit_plan_mode` call. */
export function manualPlanExitReminder(currentMode: string): string {
	return `<system-reminder>
The approval mode changed outside the approved ${EXIT_PLAN_MODE_TOOL_NAME} flow.
The current approval mode is: ${currentMode}.
Plan mode is no longer active. This notice supersedes any earlier reminder that plan mode is active. Do not call ${EXIT_PLAN_MODE_TOOL_NAME}; no plan approval is pending. Continue under the current mode's permissions and confirmation requirements.
</system-reminder>`;
}
