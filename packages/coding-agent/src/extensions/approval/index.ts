/**
 * Approval modes as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createApprovalExtension()` to their extension factories.
 *
 * The session holds the mode (`getApprovalMode()`); this extension enforces it on every tool call,
 * asks the user in a dialog where the mode requires it and remembers "always allow" answers for the
 * session, runs the auto-mode classifier, keeps plan mode read-only with `exit_plan_mode` to leave
 * it, and adds the `/approval-mode` and `/plan` commands and the `--approval-mode` flag.
 */

import type { AgentMessage } from "@diffra-ai/agent-core";
import {
	APPROVAL_MODE_INFO,
	APPROVAL_MODES,
	type ApprovalMode,
	isApprovalMode,
	readApprovalModeState,
} from "../../core/approval-mode.ts";
import {
	type ApprovalAnswer,
	type ApprovalCause,
	type ApprovalRemember,
	createToolCallApproval,
} from "../../core/decisions.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ToolCallEvent,
	ToolCallEventResult,
} from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { findScope, isSubagentScopeEvent, SUBAGENT_SCOPE_CHANNEL, type SubagentScope } from "../agents/call-scopes.ts";
import { classifyAction } from "./auto-classifier.ts";
import { createExitPlanModeToolDefinition } from "./exit-plan-mode.ts";
import { manualPlanExitReminder, PLAN_MODE_REMINDER } from "./plan-reminders.ts";
import {
	type ApprovalDecision,
	decide,
	EXIT_PLAN_MODE_TOOL_NAME,
	PLAN_NO_APPROVAL_MESSAGE,
	type PolicyCall,
	type SessionApprovals,
} from "./policy.ts";

const STATUS_KEY = "approval-mode";
/** Unavailable classifier answers in a row after which calls go to the user instead. */
const MAX_UNAVAILABLE = 2;
/** Classifier blocks in a row after which the next block goes to the user, so the agent is not stuck. */
const MAX_BLOCKS = 3;

/** Create the approval extension. */
export function createApprovalExtension(): ExtensionFactory {
	return (diffra) => {
		let approvals = newApprovals();
		let blocks = 0;
		let unavailable = 0;
		let approvedPlanExit = false;
		let manualPlanExitPending = false;
		let autoNoticeShown = false;
		// Dialogs run one at a time; parallel tool calls wait their turn.
		let dialogs: Promise<unknown> = Promise.resolve();
		// Running subagents, by the id of their `agent` call; their calls follow the subagent's mode.
		const scopes = new Map<string, SubagentScope>();
		diffra.events.on(SUBAGENT_SCOPE_CHANNEL, (event) => {
			if (!isSubagentScopeEvent(event)) return;
			if (event.kind === "start")
				scopes.set(event.callId, { background: event.background, approvalMode: event.approvalMode });
			else scopes.delete(event.callId);
		});

		const cycleKeyText = () => keyText("app.approvalMode.cycle") || "/approval-mode";
		const prePlanMode = (ctx: ExtensionContext) => readApprovalModeState(ctx.sessionManager.getBranch())?.prePlanMode;

		diffra.registerFlag("approval-mode", {
			description: "Approval mode to start in: plan, default, auto-edit, auto, or yolo",
			type: "string",
		});

		diffra.registerTool(
			createExitPlanModeToolDefinition(diffra, {
				onApproved: () => {
					approvedPlanExit = true;
				},
				cycleKeyText,
			}),
		);

		diffra.registerCommand("approval-mode", {
			description: "Show or change the approval mode (plan, default, auto-edit, auto, yolo)",
			getArgumentCompletions: (prefix) =>
				[...APPROVAL_MODES, "--project", "--user"]
					.filter((value) => value.startsWith(prefix.trim().split(/\s+/).pop() ?? ""))
					.map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const persist = parts.includes("--project") ? "project" : parts.includes("--user") ? "user" : undefined;
				let mode: string | undefined = parts.find((part) => !part.startsWith("--"));
				if (mode === undefined) {
					const current = diffra.getApprovalMode();
					if (!ctx.hasUI) {
						ctx.ui.notify(`Approval mode: ${APPROVAL_MODE_INFO[current].name} (${current})`, "info");
						return;
					}
					const labels = APPROVAL_MODES.map(
						(item) =>
							`${item === current ? "● " : "  "}${APPROVAL_MODE_INFO[item].name} (${item}): ${APPROVAL_MODE_INFO[item].description}`,
					);
					const answer = await ctx.ui.select("Approval mode", labels);
					mode = APPROVAL_MODES[labels.indexOf(answer ?? "")];
					if (mode === undefined) return;
				}
				if (!isApprovalMode(mode)) {
					ctx.ui.notify(`Unknown approval mode "${mode}". Use one of: ${APPROVAL_MODES.join(", ")}.`, "error");
					return;
				}
				try {
					diffra.setApprovalMode(mode, { persist });
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				ctx.ui.notify(
					`Approval mode: ${APPROVAL_MODE_INFO[mode].name}${persist ? ` (saved to ${persist} settings)` : ""}`,
					"info",
				);
			},
		});

		diffra.registerCommand("plan", {
			description: "Enter plan mode, optionally with a request to plan; /plan exit restores the previous mode",
			handler: async (args, ctx) => {
				const text = args.trim();
				if (text === "exit") {
					if (diffra.getApprovalMode() !== "plan") {
						ctx.ui.notify("Not in plan mode.", "info");
						return;
					}
					const mode = prePlanMode(ctx) ?? "default";
					diffra.setApprovalMode(mode);
					ctx.ui.notify(`Exited plan mode. Approval mode: ${APPROVAL_MODE_INFO[mode].name}`, "info");
					return;
				}
				if (diffra.getApprovalMode() !== "plan") {
					diffra.setApprovalMode("plan");
					ctx.ui.notify("Plan mode: read-only until you approve a plan.", "info");
				}
				if (text) diffra.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			},
		});

		diffra.on("session_start", (event, ctx) => {
			approvals = newApprovals();
			blocks = 0;
			unavailable = 0;
			manualPlanExitPending = false;
			const flag = diffra.getFlag("approval-mode");
			if (event.reason === "startup" && typeof flag === "string" && flag) {
				if (isApprovalMode(flag)) diffra.setApprovalMode(flag);
				else ctx.ui.notify(`Unknown --approval-mode "${flag}". Use one of: ${APPROVAL_MODES.join(", ")}.`, "error");
			}
			syncExitPlanTool(diffra);
			updateStatus(ctx, diffra.getApprovalMode());
		});

		diffra.on("approval_mode_change", (event, ctx) => {
			if (event.previousMode === "plan" && !approvedPlanExit) manualPlanExitPending = true;
			if (event.mode === "plan") manualPlanExitPending = false;
			approvedPlanExit = false;
			blocks = 0;
			unavailable = 0;
			syncExitPlanTool(diffra);
			updateStatus(ctx, event.mode);
			if (event.mode === "auto" && !autoNoticeShown && ctx.hasUI) {
				autoNoticeShown = true;
				ctx.ui.notify(
					"Auto mode: a classifier model reviews shell commands, web access, edits outside the project, and other tools, and blocks risky ones. Read-only tools and edits inside the project run without review.",
					"info",
				);
			}
		});

		diffra.on("context", (event) => {
			const mode = diffra.getApprovalMode();
			const reminder =
				mode === "plan" ? PLAN_MODE_REMINDER : manualPlanExitPending ? manualPlanExitReminder(mode) : undefined;
			if (!reminder) return undefined;
			manualPlanExitPending = false;
			const message: AgentMessage = {
				role: "custom",
				customType: "approval-mode-reminder",
				content: reminder,
				display: false,
				timestamp: Date.now(),
			};
			return { messages: [...event.messages, message] };
		});

		diffra.on("tool_call", async (event, ctx) => {
			const call = toPolicyCall(diffra, event);
			const scope = event.parentToolCallId ? findScope(scopes, event.toolCallId) : undefined;
			const evaluate = () =>
				decide(scope?.approvalMode ?? diffra.getApprovalMode(), call, approvals, {
					cwd: ctx.cwd,
					classifyAllShell: diffra.getSettings().permissions?.autoMode?.classifyAllShell === true,
				});
			let decision = evaluate();
			if (decision.kind === "classify") decision = await classify(call, ctx);
			if (decision.kind === "allow") return undefined;
			if (decision.kind === "block") return { block: true, reason: decision.reason };
			if (scope?.background) {
				return {
					block: true,
					reason: `This ${call.toolName} call needs approval, but agents running in the background cannot ask the user, so it was denied. Run the agent in the foreground (run_in_background: false) to approve its calls.`,
				};
			}
			return ask(decision, call, event.toolCallId, ctx, evaluate);
		});

		/** Run the classifier; after repeated blocks or outages the user decides instead. */
		async function classify(call: PolicyCall, ctx: ExtensionContext): Promise<ReviewedDecision> {
			const manual = (cause: ApprovalCause, title: string): ReviewedDecision => ({
				kind: "ask",
				title,
				cause,
				remember: undefined,
			});
			if (unavailable >= MAX_UNAVAILABLE) {
				unavailable = 0;
				return manual(
					{ kind: "auto-unavailable" },
					`Auto mode cannot approve this ${call.toolName} call on its own. Allow it?\n\n  ${JSON.stringify(call.input).slice(0, 300)}`,
				);
			}
			const settings = diffra.getSettings();
			const model = resolveFastModel(settings, ctx.modelRegistry, ctx.model);
			const timeoutMs =
				settings.permissions?.autoMode?.classifier?.timeouts?.stage1Ms ??
				SETTINGS_DEFAULTS.autoModeClassifierTimeoutMs;
			const verdict = model
				? await classifyAction(
						{ toolName: call.toolName, input: call.input, cwd: ctx.cwd, userRequest: latestUserRequest(ctx) },
						settings.permissions?.autoMode,
						model,
						ctx.modelRegistry,
						{ timeoutMs, signal: ctx.signal },
					)
				: { kind: "unavailable" as const, reason: "no model is selected" };
			if (verdict.kind === "allow") {
				blocks = 0;
				unavailable = 0;
				return { kind: "allow" };
			}
			if (verdict.kind === "unavailable") {
				unavailable++;
				return {
					kind: "block",
					reason: `Auto mode could not review this action (${verdict.reason}), so it was blocked. Do not retry it unchanged; continue with other work or ask the user.`,
				};
			}
			unavailable = 0;
			blocks++;
			if (blocks >= MAX_BLOCKS) {
				blocks = 0;
				return manual(
					{ kind: "auto-blocked", reason: verdict.reason },
					`Auto mode blocked this ${MAX_BLOCKS} times in a row: ${verdict.reason}\n\nAllow this ${call.toolName} call?`,
				);
			}
			return {
				kind: "block",
				reason: `Auto mode blocked this action: ${verdict.reason}. Do not retry it through wrappers; choose a safer approach or ask the user.`,
			};
		}

		/**
		 * Ask the user, one dialog at a time; an earlier answer may already allow this call. Hosts that
		 * render approvals get the structured request, others a `select`.
		 */
		async function ask(
			decision: AskDecision,
			call: PolicyCall,
			toolCallId: string,
			ctx: ExtensionContext,
			evaluate: () => ApprovalDecision,
		): Promise<ToolCallEventResult | undefined> {
			if (!ctx.hasUI) {
				const mode = diffra.getApprovalMode();
				return {
					block: true,
					reason:
						mode === "plan"
							? PLAN_NO_APPROVAL_MESSAGE
							: `This ${call.toolName} call needs approval in ${APPROVAL_MODE_INFO[mode].name} mode, but no interactive UI is available to ask. It was not run.`,
				};
			}
			const turn = dialogs.then(async () => {
				const current = evaluate();
				if (current.kind === "allow") return undefined;
				if (current.kind === "block") return { block: true, reason: current.reason };
				const prompt = current.kind === "ask" ? current : decision;
				const answer = ctx.ui.approve
					? await ctx.ui.approve(
							await createToolCallApproval(
								{
									title: prompt.title,
									toolName: call.toolName,
									toolCallId,
									input: call.input,
									cause: prompt.cause,
									remember: prompt.remember,
								},
								diffra.getSettings(),
								ctx,
							),
							{ signal: ctx.signal },
						)
					: await answerWithSelect(prompt, ctx);
				if (answer?.kind === "once") return undefined;
				if (answer?.kind === "always") {
					if (prompt.remember) remember(prompt.remember);
					return undefined;
				}
				const feedback = answer?.feedback?.trim();
				return {
					block: true,
					reason: `The user denied this ${call.toolName} call.${feedback ? ` The user said: ${feedback}` : ""}`,
				};
			});
			dialogs = turn.catch(() => undefined);
			return turn;
		}

		function remember(choice: ApprovalRemember): void {
			if (choice.kind === "tool") approvals.tools.add(choice.name);
			else if (choice.kind === "shell") for (const root of choice.roots) approvals.shellRoots.add(root);
			else approvals.edits = true;
		}
	};
}

/** A decision after the classifier ran: allow, block, or ask the user. */
type ReviewedDecision = Exclude<ApprovalDecision, { kind: "classify" }>;
type AskDecision = Extract<ApprovalDecision, { kind: "ask" }>;

function newApprovals(): SessionApprovals {
	return { tools: new Set(), shellRoots: new Set(), edits: false };
}

/** Ask with `select`, for hosts that do not render approvals. */
async function answerWithSelect(prompt: AskDecision, ctx: ExtensionContext): Promise<ApprovalAnswer | undefined> {
	const once = "Yes, allow once";
	const always = prompt.remember ? rememberLabel(prompt.remember) : undefined;
	const answer = await ctx.ui.select(prompt.title, [once, ...(always ? [always] : []), "No"], { signal: ctx.signal });
	if (answer === undefined) return undefined;
	if (answer === once) return { kind: "once" };
	return answer === always ? { kind: "always" } : { kind: "deny" };
}

function rememberLabel(choice: ApprovalRemember): string {
	if (choice.kind === "tool") return `Yes, always allow ${choice.name} this session`;
	if (choice.kind === "shell")
		return `Yes, always allow ${choice.roots.map((root) => `\`${root}\``).join(", ")} commands this session`;
	return "Yes, allow all edits this session";
}

function toPolicyCall(diffra: ExtensionAPI, event: ToolCallEvent): PolicyCall {
	const annotations = diffra.getAllTools().find((tool) => tool.name === event.toolName)?.annotations;
	return {
		toolName: event.toolName,
		// Validated tool arguments are always an object; the event types them per tool.
		input: event.input as Record<string, unknown>,
		readOnlyHint: annotations?.readOnlyHint === true,
		openWorldHint: annotations?.openWorldHint === true,
	};
}

/** `exit_plan_mode` is declared to the model only in plan mode. */
function syncExitPlanTool(diffra: ExtensionAPI): void {
	const active = diffra.getActiveTools();
	const declared = active.includes(EXIT_PLAN_MODE_TOOL_NAME);
	const plan = diffra.getApprovalMode() === "plan";
	if (plan && !declared) diffra.setActiveTools([...active, EXIT_PLAN_MODE_TOOL_NAME]);
	else if (!plan && declared) diffra.setActiveTools(active.filter((name) => name !== EXIT_PLAN_MODE_TOOL_NAME));
}

const STATUS_TEXT: Record<ApprovalMode, string | undefined> = {
	plan: "⏸ plan mode",
	default: "⏸ ask permissions",
	"auto-edit": "⏵⏵ accept edits",
	auto: "⏵ auto mode",
	yolo: undefined,
};

function updateStatus(ctx: ExtensionContext, mode: ApprovalMode): void {
	const text = STATUS_TEXT[mode];
	ctx.ui.setStatus(STATUS_KEY, text ? ctx.ui.theme.fg(mode === "plan" ? "warning" : "accent", text) : undefined);
}

/** The text of the latest user message on the branch, for the classifier. */
function latestUserRequest(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		return typeof content === "string"
			? content
			: content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
	}
	return undefined;
}

export default createApprovalExtension();
