/**
 * The `exit_plan_mode` tool: the model presents its plan, and the user approves it, choosing the mode
 * to continue in, or keeps planning. Only the user's answer in the dialog approves a plan.
 */

import { Container, Markdown, Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import { APPROVAL_MODE_INFO, type ApprovalMode, readApprovalModeState } from "../../core/approval-mode.ts";
import type { ExtensionAPI, ToolDefinition } from "../../core/extensions/types.ts";
import { getMarkdownTheme } from "../../modes/interactive/theme/theme.ts";
import { EXIT_PLAN_MODE_TOOL_NAME } from "./policy.ts";

const exitPlanModeSchema = Type.Object({
	plan: Type.String({
		description:
			"The plan you came up with, that you want to run by the user for approval. Supports markdown. The plan should be pretty concise. Must contain your actual plan content; empty strings are rejected.",
	}),
});

const DESCRIPTION = `Use this tool when you are in plan mode and have finished presenting your plan and are ready to code. This will prompt the user to exit plan mode.

## When to Use This Tool
IMPORTANT: Only use this tool when the task requires planning the implementation steps of a task that requires writing code. For research tasks where you're gathering information, searching files, reading files or in general trying to understand the codebase, do NOT use this tool.

## Before Using This Tool
Ensure your plan is complete and unambiguous:
- If you have unresolved questions about requirements or approach, ask the user first
- The plan parameter MUST contain your actual plan content; empty strings will be rejected
- Once your plan is finalized, use THIS tool to request approval

Do NOT ask "Is this plan okay?" or "Should I proceed?" in prose; that is exactly what this tool does.`;

/** `details` of an `exit_plan_mode` result: whether the plan was approved, and the mode chosen. */
export type ExitPlanModeDetails = { approved: true; mode: ApprovalMode } | { approved: false };

/** Create `exit_plan_mode`. `onApproved` runs before the mode changes, so the change is not reported as manual. */
export function createExitPlanModeToolDefinition(
	diffra: ExtensionAPI,
	options: { onApproved(): void; cycleKeyText(): string },
): ToolDefinition<typeof exitPlanModeSchema, ExitPlanModeDetails> {
	return {
		name: EXIT_PLAN_MODE_TOOL_NAME,
		label: "ExitPlanMode",
		description: DESCRIPTION,
		parameters: exitPlanModeSchema,
		defaultActive: false,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const mode = diffra.getApprovalMode();
			if (mode !== "plan") {
				throw new Error(
					`You are not in plan mode (current mode: ${mode}). The user may have manually switched modes via ${options.cycleKeyText()} or /approval-mode. Do not call ${EXIT_PLAN_MODE_TOOL_NAME} again. Continue working in the current mode.`,
				);
			}
			if (params.plan.trim() === "")
				throw new Error("The plan parameter must contain your actual plan; empty plans are rejected.");
			const notApproved = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: { approved: false as const },
			});
			if (!ctx.hasUI)
				return notApproved(
					"Plan execution was not approved: no approval surface is available. Remaining in plan mode.",
				);

			const previous = readApprovalModeState(ctx.sessionManager.getBranch())?.prePlanMode ?? "default";
			const choices: Array<{ label: string; mode: ApprovalMode | undefined }> = [
				{ label: `Yes, restore the previous mode (${APPROVAL_MODE_INFO[previous].name})`, mode: previous },
				{ label: "Yes, and auto-accept edits", mode: "auto-edit" },
				{ label: "Yes, and manually approve edits", mode: "default" },
				{ label: "No, keep planning", mode: undefined },
			];
			const answer = await ctx.ui.select(
				"Would you like to proceed?",
				choices.map((choice) => choice.label),
				{ signal },
			);
			const target = choices.find((choice) => choice.label === answer)?.mode;
			if (target === undefined || signal?.aborted)
				return notApproved("Plan execution was not approved. Remaining in plan mode.");
			if (diffra.getApprovalMode() !== "plan") {
				return notApproved("Plan approval is stale because the approval mode changed. No action was taken.");
			}
			options.onApproved();
			diffra.setApprovalMode(target);
			return {
				content: [
					{
						type: "text",
						text: "User approved. You can now start coding. Start with updating your todo list if applicable.",
					},
				],
				details: { approved: true, mode: target },
			};
		},
		renderCall(args, theme, context) {
			const container = (context.lastComponent as Container | undefined) ?? new Container();
			container.clear();
			container.addChild(new Text(theme.fg("toolTitle", theme.bold(EXIT_PLAN_MODE_TOOL_NAME)), 0, 0));
			if (args.plan) container.addChild(new Markdown(args.plan, 0, 0, getMarkdownTheme()));
			return container;
		},
		renderResult(result, _options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details;
			if (context.isError || !details) {
				text.setText(theme.fg("error", result.content.find((part) => part.type === "text")?.text ?? ""));
			} else if (details.approved) {
				text.setText(
					theme.fg("success", `Plan approved, continuing in ${APPROVAL_MODE_INFO[details.mode].name} mode`),
				);
			} else {
				text.setText(theme.fg("warning", "Plan not approved, still in plan mode"));
			}
			return text;
		},
	};
}
