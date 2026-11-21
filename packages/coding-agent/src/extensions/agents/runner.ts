/**
 * One subagent run: a separate agent loop with its own context (the system prompt from its definition
 * and the task prompt, none of the parent's history) and its own tool set. It ends with a final answer
 * or at its turn or time limit, on cancellation, or on an error.
 */

import { Agent, type AgentMessage, type AgentTool, type ThinkingLevel } from "@diffra-ai/agent-core";
import type { Api, AssistantMessage, Model, Usage } from "@diffra-ai/ai";
import { convertToLlm } from "../../core/messages.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import type { AgentDefinition } from "./definitions.ts";

/** How a run ended, with the text the agent produced. */
export type SubagentOutcome =
	| { kind: "goal"; text: string }
	| { kind: "error"; message: string; partial: string }
	| { kind: "cancelled"; partial: string }
	| { kind: "timeout"; partial: string }
	| { kind: "max-turns"; partial: string };

/** A tool call of the subagent, for progress display. */
export type SubagentToolCall = { name: string; summary: string; status: "running" | "done" | "error" };

/** Live state of a run. */
export interface SubagentProgress {
	turns: number;
	toolUses: number;
	tokens: number;
	/** The latest tool calls, oldest first. */
	recentToolCalls: SubagentToolCall[];
}

export interface SubagentRunResult {
	outcome: SubagentOutcome;
	usage: Usage | undefined;
	messages: AgentMessage[];
	progress: SubagentProgress;
	durationMs: number;
}

const RECENT_TOOL_CALLS = 10;
const NON_INTERACTIVE_RULES = `

Important Rules:
- You operate in non-interactive mode: do not ask the user questions; proceed with available context.
- Use tools only when necessary to obtain facts or make changes.
- When the task is complete, return the final result as a normal model response (not a tool call) and stop.`;
const FINAL_ANSWER_NUDGE = "Please provide the final result now and stop calling tools.";

/** Run `definition` on `prompt` with `tools`. Never rejects; failures end the run with an `error` outcome. */
export async function runSubagent(options: {
	definition: AgentDefinition;
	prompt: string;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	tools: AgentTool[];
	cwd: string;
	registry: ModelRegistry;
	signal: AbortSignal;
	onProgress?: (progress: SubagentProgress) => void;
}): Promise<SubagentRunResult> {
	const { definition } = options;
	const startedAt = Date.now();
	const progress: SubagentProgress = { turns: 0, toolUses: 0, tokens: 0, recentToolCalls: [] };
	let usage: Usage | undefined;
	let stop: "timeout" | "max-turns" | undefined;
	const agent = new Agent({
		streamFn: (model, context, streamOptions) => options.registry.streamSimple(model, context, streamOptions),
		convertToLlm,
		initialState: {
			model: options.model,
			thinkingLevel: options.thinkingLevel,
			systemPrompt: buildSystemPrompt(definition, options.prompt, options.cwd),
			tools: options.tools,
			messages: [],
		},
	});
	const toolCalls = new Map<string, SubagentToolCall>();
	agent.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			const call: SubagentToolCall = { name: event.toolName, summary: summarizeArgs(event.args), status: "running" };
			toolCalls.set(event.toolCallId, call);
			progress.toolUses++;
			progress.recentToolCalls = [...progress.recentToolCalls, call].slice(-RECENT_TOOL_CALLS);
		} else if (event.type === "tool_execution_end") {
			const call = toolCalls.get(event.toolCallId);
			if (call) call.status = event.isError ? "error" : "done";
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			usage = usage ? combineUsage(usage, event.message.usage) : event.message.usage;
			progress.tokens += event.message.usage.output;
		} else if (event.type === "turn_end") {
			progress.turns++;
			const calledTools =
				event.message.role === "assistant" && event.message.content.some((part) => part.type === "toolCall");
			if (definition.maxTurns !== undefined && progress.turns >= definition.maxTurns && calledTools) {
				stop = "max-turns";
				agent.abort();
			}
		} else {
			return;
		}
		options.onProgress?.(progress);
	});
	const onAbort = () => agent.abort();
	options.signal.addEventListener("abort", onAbort, { once: true });
	const timer =
		definition.maxTimeMinutes === undefined
			? undefined
			: setTimeout(() => {
					stop = "timeout";
					agent.abort();
				}, definition.maxTimeMinutes * 60_000);
	try {
		await agent.prompt(options.prompt);
		if (
			!options.signal.aborted &&
			stop === undefined &&
			lastAssistantText(agent.state.messages) === "" &&
			!lastError(agent.state.messages)
		) {
			await agent.prompt(FINAL_ANSWER_NUDGE);
		}
	} catch (error) {
		return finish({ kind: "error", message: errorText(error), partial: lastAssistantText(agent.state.messages) });
	} finally {
		clearTimeout(timer);
		options.signal.removeEventListener("abort", onAbort);
	}

	function finish(outcome: SubagentOutcome): SubagentRunResult {
		return { outcome, usage, messages: agent.state.messages, progress, durationMs: Date.now() - startedAt };
	}

	const partial = lastAssistantText(agent.state.messages);
	if (options.signal.aborted) return finish({ kind: "cancelled", partial });
	if (stop === "timeout") return finish({ kind: "timeout", partial });
	if (stop === "max-turns") return finish({ kind: "max-turns", partial });
	const failure = lastError(agent.state.messages);
	if (failure) return finish({ kind: "error", message: failure, partial });
	return finish({ kind: "goal", text: cleanFinalText(partial) });
}

/** The definition's prompt with `${task_prompt}` and `${hook_context}` filled in, plus the run rules and environment. */
export function buildSystemPrompt(definition: AgentDefinition, taskPrompt: string, cwd: string): string {
	const values: Record<string, string> = { task_prompt: taskPrompt, hook_context: "" };
	const body = definition.systemPrompt.replace(/\$\{([a-zA-Z_]\w*)\}/g, (match, key: string) => values[key] ?? match);
	return `${body}${NON_INTERACTIVE_RULES}

Environment:
- Working directory: ${cwd}
- Platform: ${process.platform}
- Date: ${new Date().toISOString().slice(0, 10)}`;
}

function lastAssistant(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") return message;
	}
	return undefined;
}

function lastAssistantText(messages: readonly AgentMessage[]): string {
	const message = lastAssistant(messages);
	if (!message) return "";
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("")
		.trim();
}

function lastError(messages: readonly AgentMessage[]): string | undefined {
	const message = lastAssistant(messages);
	return message?.stopReason === "error" ? (message.errorMessage ?? "the model request failed") : undefined;
}

/** The final answer without `<analysis>` blocks and `<summary>` tags. */
function cleanFinalText(text: string): string {
	const cleaned = text
		.replace(/<analysis>[\s\S]*?<\/analysis>/g, "")
		.replace(/<\/?summary>/g, "")
		.trim();
	return cleaned || "(subagent produced no model-visible output)";
}

function summarizeArgs(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const record = args as Record<string, unknown>;
	const main = record.command ?? record.path ?? record.pattern ?? record.query ?? record.url ?? record.description;
	const text = typeof main === "string" ? main : JSON.stringify(args);
	return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
