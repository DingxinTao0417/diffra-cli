/**
 * The `agent` tool: delegate a task to a subagent with its own context and tools, in the foreground
 * (the call returns the agent's answer) or in the background (the answer arrives later as a
 * `<task-notification>` message). The subagent's tool calls run through this session's tool pipeline,
 * so validation and approval apply to them as to the parent's own calls.
 */

import type { AgentTool } from "@diffra-ai/agent-core";
import type { Api, Model } from "@diffra-ai/ai";
import { Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import type { ApprovalMode } from "../../core/approval-mode.ts";
import type { ExtensionToolContext, ToolDefinition } from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";
import type { Settings } from "../../core/settings-schema.ts";
import { TASK_STOP_TOOL_NAME } from "../../core/tools/background-tasks.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { type BackgroundAgent, type BackgroundAgents, incompleteResult, settle } from "./background.ts";
import { DEFAULT_AGENT_TYPE } from "./builtin-agents.ts";
import type { SubagentScope } from "./call-scopes.ts";
import { type AgentDefinition, findAgent } from "./definitions.ts";
import { runSubagent, type SubagentProgress, type SubagentRunResult } from "./runner.ts";

export const AGENT_TOOL_NAME = "agent";

/** Tools a subagent never gets: they belong to the parent's conversation with the user. */
const EXCLUDED_FROM_SUBAGENTS = new Set([
	"todo_write",
	"exit_plan_mode",
	"ask_user_question",
	"get_goal",
	"update_goal",
	"enter_worktree",
	"exit_worktree",
	TASK_STOP_TOOL_NAME,
]);

const agentSchema = Type.Object(
	{
		description: Type.String({ description: "A short (3-5 word) description of the task" }),
		prompt: Type.String({ description: "The task for the agent to perform" }),
		subagent_type: Type.Optional(
			Type.String({
				description: `The type of specialized agent to use. If omitted, ${DEFAULT_AGENT_TYPE} is used.`,
			}),
		),
		run_in_background: Type.Optional(
			Type.Boolean({
				description:
					"Run the agent in the background and get its result later as a <task-notification>. Omitted: the agent definition's background field, then the agents.defaultBackground setting (true by default). Set false to wait for the result.",
			}),
		),
	},
	{ additionalProperties: false },
);

/** `details` of an `agent` result: what the row shows while the agent runs and after. */
export type AgentToolDetails = {
	agentType: string;
	description: string;
	status: "running" | "completed" | "failed" | "cancelled" | "background";
	progress?: SubagentProgress;
	durationMs?: number;
	taskId?: string;
};

/** What the tool needs from its extension. */
export interface AgentToolHost {
	agents(): readonly AgentDefinition[];
	settings(): Settings;
	approvalMode(): ApprovalMode;
	/** Nesting depth of a call: 1 for the parent session's own calls. */
	depthOf(toolCallId: string): number;
	enterScope(callId: string, agentType: string, scope: SubagentScope, depth: number): void;
	exitScope(callId: string, agentType: string, lastMessage: string): void;
	background: BackgroundAgents;
	/** Tell the parent agent that a background agent finished. */
	notify(agent: BackgroundAgent): void;
}

/** Create the `agent` tool for the agents currently defined. */
export function createAgentToolDefinition(host: AgentToolHost): ToolDefinition<typeof agentSchema, AgentToolDetails> {
	return {
		name: AGENT_TOOL_NAME,
		label: "Agent",
		description: describeTool(host.agents()),
		promptSnippet: "Delegate independent multi-step work or broad research to a subagent",
		parameters: agentSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (params.description.trim() === "") throw new Error('Parameter "description" must be a non-empty string.');
			if (params.prompt.trim() === "") throw new Error('Parameter "prompt" must be a non-empty string.');
			const type = params.subagent_type?.trim() || DEFAULT_AGENT_TYPE;
			const definition = findAgent(host.agents(), type);
			if (!definition) {
				throw new Error(
					`Subagent "${type}" not found. Available subagents: ${host
						.agents()
						.map((agent) => agent.name)
						.join(", ")}`,
				);
			}
			const settings = host.settings();
			const maxDepth = Math.min(100, Math.max(1, Math.floor(settings.agents?.maxSubagentDepth ?? 5)));
			const depth = host.depthOf(toolCallId);
			if (depth > maxDepth) {
				throw new Error(
					`Error: sub-agent nesting depth limit reached (max ${maxDepth} level(s)). Complete this task directly with your own tools instead of spawning another sub-agent.`,
				);
			}
			if (depth > 1 && params.run_in_background === true) {
				throw new Error(
					"Error: run_in_background: true is not supported from within a sub-agent. Run this agent in the foreground (omit run_in_background or set it to false).",
				);
			}
			const model = resolveAgentModel(definition, settings, ctx);
			const background =
				depth === 1 &&
				(params.run_in_background ?? definition.background ?? settings.agents?.defaultBackground ?? true);
			const scope: SubagentScope = {
				background,
				approvalMode: childApprovalMode(host.approvalMode(), definition, ctx.isProjectTrusted()),
			};
			const tools = childTools(ctx, definition, depth < maxDepth);
			const run = (runSignal: AbortSignal, onProgress: (progress: SubagentProgress) => void) => {
				host.enterScope(toolCallId, definition.name, scope, depth);
				return runSubagent({
					definition,
					prompt: params.prompt,
					model,
					thinkingLevel: ctx.thinkingLevel ?? "off",
					tools,
					cwd: ctx.cwd,
					registry: ctx.modelRegistry,
					signal: runSignal,
					onProgress,
				}).then((result) => {
					const outcome = result.outcome;
					host.exitScope(toolCallId, definition.name, outcome.kind === "goal" ? outcome.text : outcome.partial);
					return result;
				});
			};
			const details = (
				status: AgentToolDetails["status"],
				extra: Partial<AgentToolDetails> = {},
			): AgentToolDetails => ({
				agentType: definition.name,
				description: params.description,
				status,
				...extra,
			});

			if (background) {
				const agent = host.background.launch(
					{ agentType: definition.name, description: params.description, toolCallId },
					async (entry) => {
						const result = await run(entry.controller.signal, (progress) => {
							entry.progress = { ...progress };
							host.background.update(entry);
						});
						finishBackground(entry, result, host);
					},
				);
				return {
					content: [
						{
							type: "text",
							text: `Background agent launched successfully.\ntask_id: ${agent.id} (internal ID; do not mention it to the user. Use ${TASK_STOP_TOOL_NAME} with this ID to cancel it.)\nThe agent is working in the background. Its result arrives as a <task-notification> for this task_id in a later turn; you will not see it in this turn.\nDo not treat the agent as cancelled or relaunch it because the notification has not arrived yet; continue with other work or end your turn.\nDo not duplicate this agent's work, and never predict its findings.`,
						},
					],
					details: details("background", { taskId: agent.id }),
				};
			}

			const result = await run(signal ?? new AbortController().signal, (progress) =>
				onUpdate?.({
					content: [{ type: "text", text: `${definition.name}: ${params.description}` }],
					details: details("running", { progress: { ...progress } }),
				}),
			);
			return toForegroundResult(result, details);
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const type = args.subagent_type?.trim() || DEFAULT_AGENT_TYPE;
			text.setText(
				`${theme.fg("toolTitle", theme.bold(AGENT_TOOL_NAME))} ${theme.fg("accent", type)} ${theme.fg("muted", args.description ?? "")}`,
			);
			return text;
		},
		renderResult(result, { expanded }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const output = result.content.find((part) => part.type === "text")?.text ?? "";
			const details = result.details;
			if (context.isError || !details) {
				text.setText(theme.fg("error", output));
				return text;
			}
			const lines = [formatStatusLine(details, theme)];
			for (const call of details.progress?.recentToolCalls.slice(expanded ? 0 : -5) ?? []) {
				const marker = call.status === "running" ? "◐" : call.status === "error" ? "✗" : "●";
				const color = call.status === "error" ? "error" : call.status === "running" ? "accent" : "muted";
				lines.push(
					`  ${theme.fg(color, marker)} ${theme.fg("toolOutput", call.name)} ${theme.fg("muted", call.summary)}`,
				);
			}
			if (expanded && details.status !== "running" && details.status !== "background") {
				lines.push("", theme.fg("toolOutput", output));
			}
			text.setText(lines.join("\n"));
			return text;
		},
	};
}

/** The model of a subagent: the session's, the `fastModel`, or the one the definition names. */
function resolveAgentModel(definition: AgentDefinition, settings: Settings, ctx: ExtensionToolContext): Model<Api> {
	const session = ctx.model;
	if (!session) throw new Error("No model is selected.");
	if (!definition.model) return session;
	if (definition.model === "fast") return resolveFastModel(settings, ctx.modelRegistry, session) ?? session;
	const model = findExactModelReferenceMatch(definition.model, ctx.modelRegistry.getAll());
	if (!model) throw new Error(`Model "${definition.model}" of subagent "${definition.name}" was not found.`);
	return model;
}

/**
 * The approval mode of a subagent's calls: a permissive parent mode carries over; otherwise the
 * definition's mode (a permissive one only in a trusted project), then plan from a planning parent,
 * then auto-edit in a trusted project.
 */
export function childApprovalMode(
	parent: ApprovalMode,
	definition: AgentDefinition,
	projectTrusted: boolean,
): ApprovalMode {
	if (parent === "yolo" || parent === "auto-edit" || parent === "auto") return parent;
	const own = definition.approvalMode;
	if (own) return !projectTrusted && (own === "yolo" || own === "auto-edit" || own === "auto") ? parent : own;
	if (parent === "plan") return "plan";
	return projectTrusted ? "auto-edit" : parent;
}

/**
 * The subagent's tools: the parent's callable tools, narrowed to `tools` and without
 * `disallowedTools` (an `mcp__server` entry removes that server's tools), never the parent-only
 * tools, and `agent` only while nesting is allowed. Each forwards to `ctx.executeTool()`.
 */
export function childTools(ctx: ExtensionToolContext, definition: AgentDefinition, allowNesting: boolean): AgentTool[] {
	const allowed = definition.tools ? new Set(definition.tools.map((name) => name.toLowerCase())) : undefined;
	const blocked = (name: string) =>
		definition.disallowedTools?.some((entry) => name === entry || name.startsWith(`${entry}__`)) ?? false;
	return ctx.tools
		.filter((tool) => !allowed || allowed.has(tool.name.toLowerCase()))
		.filter((tool) => !blocked(tool.name) && !EXCLUDED_FROM_SUBAGENTS.has(tool.name))
		.filter((tool) => tool.name !== AGENT_TOOL_NAME || allowNesting)
		.map((tool) => ({
			name: tool.name,
			label: tool.label,
			description: tool.description,
			parameters: tool.parameters,
			...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
			execute: async (_id, params, signal, onUpdate) => {
				const outcome = await ctx.executeTool(tool.name, params, { signal, onUpdate });
				return outcome.isError ? { ...outcome.result, isError: true } : outcome.result;
			},
		}));
}

function toForegroundResult(
	result: SubagentRunResult,
	details: (status: AgentToolDetails["status"], extra?: Partial<AgentToolDetails>) => AgentToolDetails,
) {
	const outcome = result.outcome;
	const extra = { progress: result.progress, durationMs: result.durationMs };
	const usage = result.usage ? { usage: result.usage } : {};
	if (outcome.kind === "goal") {
		return {
			content: [{ type: "text" as const, text: outcome.text }],
			details: details("completed", extra),
			...usage,
		};
	}
	const status = outcome.kind === "cancelled" ? "cancelled" : outcome.kind === "error" ? "failed" : "completed";
	return {
		content: [{ type: "text" as const, text: incompleteResult(outcome) }],
		details: details(status, extra),
		...(outcome.kind === "error" ? { isError: true } : {}),
		...usage,
	};
}

function finishBackground(agent: BackgroundAgent, result: SubagentRunResult, host: AgentToolHost): void {
	agent.progress = result.progress;
	settle(agent, result.outcome);
	host.background.update(agent);
	host.notify(agent);
}

function formatStatusLine(details: AgentToolDetails, theme: Theme): string {
	const progress = details.progress;
	const stats = progress
		? ` · ${progress.toolUses} tool ${progress.toolUses === 1 ? "use" : "uses"} · ${progress.tokens} tokens`
		: "";
	const duration = details.durationMs === undefined ? "" : ` · ${(details.durationMs / 1000).toFixed(1)}s`;
	switch (details.status) {
		case "background":
			return theme.fg("muted", `Running in the background (${details.taskId ?? ""})`);
		case "running":
			return theme.fg("accent", `Running${stats}`);
		case "failed":
			return theme.fg("error", `Failed${stats}${duration}`);
		case "cancelled":
			return theme.fg("warning", `Cancelled${stats}${duration}`);
		case "completed":
			return theme.fg("success", `Done${stats}${duration}`);
	}
}

function describeTool(agents: readonly AgentDefinition[]): string {
	const list =
		agents.length > 0
			? agents.map((agent) => `- **${agent.name}**: ${agent.description}`).join("\n")
			: "No subagents are currently configured. You can create subagents using the /agents command.";
	return `Delegate complex, independent work to specialized agents for explicit parallel requests or broad codebase research that clearly needs more than 3 searches.

Available agent types:
${list}

Specify subagent_type to choose an agent. If omitted, the ${DEFAULT_AGENT_TYPE} agent is used.

When NOT to use the agent tool:
- To read a specific file path, use read or find instead.
- To find a specific class or function definition, use grep instead.
- To search code within 2-3 known files, use read instead.

Usage notes:
- Give each agent a short (3-5 word) description.
- Delegate bounded, independent tasks and keep the critical path in your own work; do not duplicate work you delegated.
- Agents that run at the same time need disjoint write scopes; launch them in one message with several tool calls.
- The agent's result is not shown to the user; relay what matters in your own reply.
- Treat an agent's output as evidence to verify, not as ground truth.
- When an agent description says to use it proactively, do so.

Background agents:
- Agents run in the background by default: the call returns a task_id at once and the result arrives later as a <task-notification> message. Set run_in_background to false to wait for the result instead.
- While an agent runs, do not poll for it, predict its findings, or relaunch it because its notification has not arrived; continue with other work or end your turn.
- Cancel one with ${TASK_STOP_TOOL_NAME}.`;
}
