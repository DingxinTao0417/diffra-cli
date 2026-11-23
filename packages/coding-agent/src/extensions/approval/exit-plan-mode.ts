/**
 * The `exit_plan_mode` tool: the model presents its plan, and the user approves it, choosing the mode
 * to continue in, or keeps planning. Only the user's answer in the dialog approves a plan.
 *
 * Hosts that render plan approvals get the plan as a file in the project's `.diffra/plans/`, which the
 * user may edit before approving, and can also run the plan as a goal and pick the model to implement it.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Container, Markdown, Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import { CONFIG_DIR_NAME } from "../../config.ts";
import { APPROVAL_MODE_INFO, type ApprovalMode, readApprovalModeState } from "../../core/approval-mode.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../../core/extensions/types.ts";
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

/** `details` of an `exit_plan_mode` result: whether the plan was approved, the mode chosen, and whether it runs as a goal. */
export type ExitPlanModeDetails = { approved: true; mode: ApprovalMode; goal: boolean } | { approved: false };

type ExitPlanModeResult = { content: Array<{ type: "text"; text: string }>; details: ExitPlanModeDetails };

/** Create `exit_plan_mode`. `onApproved` runs before the mode changes, so the change is not reported as manual. */
export function createExitPlanModeToolDefinition(
	diffra: ExtensionAPI,
	options: { onApproved(): void; cycleKeyText(): string },
): ToolDefinition<typeof exitPlanModeSchema, ExitPlanModeDetails> {
	// Revisions of a plan replace its file; the next plan after an approval gets a file of its own.
	let planFile: string | undefined;

	/** Ask a host that renders plan approvals; it may also run the plan as a goal and switch the model. */
	async function approveWithHost(
		request: { toolCallId: string; plan: string; previous: ApprovalMode },
		approvePlan: NonNullable<ExtensionContext["ui"]["approvePlan"]>,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext,
	): Promise<ExitPlanModeResult> {
		planFile = await savePlan(request.plan, ctx.cwd, planFile);
		const answer = await approvePlan(
			{
				toolCallId: request.toolCallId,
				plan: request.plan,
				planFile,
				previousMode: request.previous,
				canRunAsGoal: diffra.getCommands().some((command) => command.name === "goal"),
			},
			{ signal },
		);
		if (answer === undefined || signal?.aborted) return notApproved(NOT_APPROVED);
		if (answer.kind === "keep-planning") {
			const feedback = answer.feedback?.trim();
			return notApproved(
				feedback
					? `The user wants to keep planning and said: ${feedback}\n\nRevise the plan, then call ${EXIT_PLAN_MODE_TOOL_NAME} again.`
					: NOT_APPROVED,
			);
		}
		if (diffra.getApprovalMode() !== "plan") return notApproved(STALE);
		const edited = planFile ? await readEditedPlan(planFile, request.plan) : undefined;
		const plan = edited ?? request.plan;
		const model = answer.model && ctx.modelRegistry.find(answer.model.provider, answer.model.id);
		if (model) await diffra.setModel(model);
		if (answer.thinkingLevel) diffra.setThinkingLevel(answer.thinkingLevel);
		options.onApproved();
		diffra.setApprovalMode(answer.mode);
		const file = planFile;
		planFile = undefined;
		if (answer.goal) {
			// `/goal` runs at once, even mid-run; its continuations start when this run settles.
			diffra.sendUserMessage(`/goal set ${goalObjective(plan, file)}`, { expandPromptTemplates: true });
		}
		const result = approved(answer.mode, answer.goal);
		if (edited === undefined) return result;
		return {
			...result,
			content: [
				{
					type: "text",
					text: `${result.content[0].text}\n\nThe user edited the plan before approving it. Follow this version:\n\n${edited}`,
				},
			],
		};
	}

	return {
		name: EXIT_PLAN_MODE_TOOL_NAME,
		label: "ExitPlanMode",
		description: DESCRIPTION,
		parameters: exitPlanModeSchema,
		defaultActive: false,
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const mode = diffra.getApprovalMode();
			if (mode !== "plan") {
				throw new Error(
					`You are not in plan mode (current mode: ${mode}). The user may have manually switched modes via ${options.cycleKeyText()} or /approval-mode. Do not call ${EXIT_PLAN_MODE_TOOL_NAME} again. Continue working in the current mode.`,
				);
			}
			if (params.plan.trim() === "")
				throw new Error("The plan parameter must contain your actual plan; empty plans are rejected.");
			if (!ctx.hasUI)
				return notApproved(
					"Plan execution was not approved: no approval surface is available. Remaining in plan mode.",
				);

			const previous = readApprovalModeState(ctx.sessionManager.getBranch())?.prePlanMode ?? "default";
			if (ctx.ui.approvePlan) {
				return approveWithHost({ toolCallId, plan: params.plan, previous }, ctx.ui.approvePlan, signal, ctx);
			}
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
			if (target === undefined || signal?.aborted) return notApproved(NOT_APPROVED);
			if (diffra.getApprovalMode() !== "plan") return notApproved(STALE);
			options.onApproved();
			diffra.setApprovalMode(target);
			return approved(target, false);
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
					theme.fg(
						"success",
						`Plan approved, continuing in ${APPROVAL_MODE_INFO[details.mode].name} mode${details.goal ? " as a goal" : ""}`,
					),
				);
			} else {
				text.setText(theme.fg("warning", "Plan not approved, still in plan mode"));
			}
			return text;
		},
	};
}

const NOT_APPROVED = "Plan execution was not approved. Remaining in plan mode.";
const STALE = "Plan approval is stale because the approval mode changed. No action was taken.";

function notApproved(text: string): ExitPlanModeResult {
	return { content: [{ type: "text", text }], details: { approved: false } };
}

function approved(mode: ApprovalMode, goal: boolean): ExitPlanModeResult {
	return {
		content: [
			{
				type: "text",
				text: "User approved. You can now start coding. Start with updating your todo list if applicable.",
			},
		],
		details: { approved: true, mode, goal },
	};
}

/**
 * Write the plan to `.diffra/plans/` in the project, into `existing` when it is a revision. Returns
 * undefined when the folder cannot be written; the plan is still in the tool call.
 */
async function savePlan(plan: string, cwd: string, existing: string | undefined): Promise<string | undefined> {
	const file = existing ?? freePlanPath(join(cwd, CONFIG_DIR_NAME, "plans"), planSlug(plan));
	try {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, plan, "utf-8");
		return file;
	} catch {
		return undefined;
	}
}

/** The plan file's content when the user changed it, or undefined when it is unchanged or unreadable. */
async function readEditedPlan(file: string, plan: string): Promise<string | undefined> {
	try {
		const content = (await readFile(file, "utf-8")).replace(/\r\n/g, "\n");
		return content.trim() !== plan.replace(/\r\n/g, "\n").trim() && content.trim() !== "" ? content : undefined;
	} catch {
		return undefined;
	}
}

const MAX_SLUG_LENGTH = 48;

/** A file name from the plan's first line or heading, such as `ipc-layer` for "# IPC layer". */
function planSlug(plan: string): string {
	const title = plan
		.split("\n")
		.map((line) => line.replace(/^#+\s*/, "").trim())
		.find((line) => line !== "");
	const slug = (title ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, MAX_SLUG_LENGTH)
		.replace(/^-+|-+$/g, "");
	return slug || "plan";
}

function freePlanPath(dir: string, slug: string): string {
	for (let index = 1; ; index++) {
		const file = join(dir, index === 1 ? `${slug}.md` : `${slug}-${index}.md`);
		if (!existsSync(file)) return file;
	}
}

function goalObjective(plan: string, planFile: string | undefined): string {
	return `Carry out the approved plan${planFile ? ` (saved in ${planFile})` : ""}: ${plan}`;
}
