/**
 * Hooks as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createHooksExtension()` to their extension factories.
 *
 * Hooks are command, HTTP, or prompt hooks declared in the `hooks` setting for lifecycle events. They
 * run on diffra's extension events: PreToolUse on `tool_call` (it can block, ask, or replace the
 * input), PostToolUse and PostToolUseFailure on `tool_result` (context for the model), UserPromptSubmit
 * on `input` (it can block the prompt), Stop on `agent_before_settle` (it can make the agent continue),
 * session and compaction events on their session events, subagent events from the agents extension,
 * and FileChanged from file watching. `/hooks` lists them.
 */

import { basename } from "node:path";
import type { ApprovalMode } from "../../core/approval-mode.ts";
import { createToolCallApproval } from "../../core/decisions.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";
import { isSubagentScopeEvent, SUBAGENT_SCOPE_CHANNEL } from "../agents/call-scopes.ts";
import { aggregate, type HookVerdict } from "./aggregate.ts";
import {
	HOOK_EVENTS,
	type HookConfig,
	type HookEventName,
	type HookTable,
	hookKey,
	parseHooksSetting,
} from "./config.ts";
import { FileChangeWatcher, matcherFiles } from "./file-watcher.ts";
import { matchesHook } from "./matcher.ts";
import { type HookInput, type HookResult, runHook } from "./runner.ts";

const STATUS_KEY = "hooks";
const CONTEXT_TYPE = "hook-context";
/** Stop hooks that block this many times in a row no longer keep the agent going. */
const STOP_BLOCK_CAP = 8;
const MAX_ASYNC_HOOKS = 10;
const TOOL_EVENTS = new Set<HookEventName>(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

/** Create the hooks extension. */
export function createHooksExtension(): ExtensionFactory {
	return (diffra) => {
		let table: HookTable = {};
		let ctxForBus: ExtensionContext | undefined;
		let stopBlocks = 0;
		let runningAsync = 0;
		const pendingContext: string[] = [];
		const toolContext = new Map<string, string>();
		const firedOnce = new Set<string>();
		const watcher = new FileChangeWatcher((file, kind) => {
			const ctx = ctxForBus;
			if (!ctx) return;
			void fire("FileChanged", { file_path: file, event: kind }, ctx, basename(file)).then((verdict) => {
				if (verdict?.watchPaths) watcher.setDynamicPaths(verdict.watchPaths);
			});
		});

		const enabled = () => diffra.getSettings().disableAllHooks !== true;

		/** Run the hooks of `event` whose matcher selects `subject`, and combine their results. */
		async function fire(
			event: HookEventName,
			fields: Record<string, unknown>,
			ctx: ExtensionContext,
			subject?: string,
		): Promise<HookVerdict | undefined> {
			if (!enabled()) return undefined;
			const groups = (table[event] ?? []).filter((group) =>
				matchesHook(group.matcher, subject, { toolNames: TOOL_EVENTS.has(event) }),
			);
			const hooks = groups.flatMap((group) => group.hooks).filter((hook) => !skipOnce(event, hook));
			if (hooks.length === 0) return undefined;
			let input: HookInput = { ...baseInput(diffra, ctx, event), ...fields };
			const runContext = {
				cwd: ctx.cwd,
				shellPath: diffra.getSettings().shellPath,
				registry: ctx.modelRegistry,
				model: resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model),
				...(ctx.signal ? { signal: ctx.signal } : {}),
			};
			const sync = hooks.filter((hook) => !(hook.type === "command" && hook.async));
			for (const hook of hooks.filter((entry) => entry.type === "command" && entry.async))
				startAsync(hook, input, runContext);
			const status = sync.find((hook) => hook.statusMessage)?.statusMessage;
			if (status && ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", status));
			let results: HookResult[];
			try {
				if (groups.some((group) => group.sequential)) {
					results = [];
					for (const hook of sync) {
						const hookContext = { ...runContext, model: modelOf(hook, ctx) ?? runContext.model };
						const result = await runHook(hook, input, hookContext);
						results.push(result);
						input = feedForward(event, input, result);
					}
				} else {
					results = await Promise.all(
						sync.map((hook) =>
							runHook(hook, input, { ...runContext, model: modelOf(hook, ctx) ?? runContext.model }),
						),
					);
				}
			} finally {
				if (status && ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
			}
			const verdict = aggregate(event, results);
			for (const error of verdict.errors) ctx.ui.notify(`${event} hook failed: ${error}`, "warning");
			if (verdict.systemMessage && !verdict.suppressOutput) ctx.ui.notify(verdict.systemMessage, "info");
			return verdict;
		}

		function skipOnce(event: HookEventName, hook: HookConfig): boolean {
			if (hook.type !== "http" || !hook.once) return false;
			const key = `${event}|${hookKey(hook)}`;
			if (firedOnce.has(key)) return true;
			firedOnce.add(key);
			return false;
		}

		function modelOf(hook: HookConfig, ctx: ExtensionContext) {
			return hook.type === "prompt" && hook.model
				? findExactModelReferenceMatch(hook.model, ctx.modelRegistry.getAll())
				: undefined;
		}

		/** Async command hooks run without waiting; what they print reaches the model with the next prompt. */
		function startAsync(hook: HookConfig, input: HookInput, runContext: Parameters<typeof runHook>[2]): void {
			if (runningAsync >= MAX_ASYNC_HOOKS) return;
			runningAsync++;
			void runHook(hook, input, { ...runContext, signal: undefined })
				.then((result) => {
					const output = result.output;
					const text = [output?.hookSpecificOutput?.additionalContext, output?.systemMessage]
						.filter(Boolean)
						.join("\n");
					if (text) pendingContext.push(text);
				})
				.finally(() => {
					runningAsync--;
				});
		}

		function reload(ctx: ExtensionContext): void {
			const parsed = parseHooksSetting(diffra.getSettings().hooks);
			table = parsed.table;
			for (const warning of parsed.warnings) ctx.ui.notify(warning, "warning");
			watcher.setStaticFiles(
				enabled() ? (table.FileChanged ?? []).flatMap((group) => matcherFiles(group.matcher, ctx.cwd)) : [],
			);
		}

		diffra.on("session_start", async (event, ctx) => {
			ctxForBus = ctx;
			stopBlocks = 0;
			firedOnce.clear();
			reload(ctx);
			if (event.reason === "reload") return;
			const source = event.reason === "new" ? "clear" : event.reason === "fork" ? "branch" : event.reason;
			const verdict = await fire("SessionStart", { source, model: ctx.model?.id ?? "" }, ctx, source);
			if (verdict?.additionalContext) pendingContext.push(verdict.additionalContext);
			if (verdict?.watchPaths) watcher.setDynamicPaths(verdict.watchPaths);
		});

		diffra.on("session_shutdown", async (event, ctx) => {
			const reason = event.reason === "new" ? "clear" : event.reason === "quit" ? "prompt_input_exit" : "other";
			await fire("SessionEnd", { reason }, ctx, reason);
			watcher.close();
			ctxForBus = undefined;
		});

		diffra.on("input", async (event, ctx) => {
			if (event.source === "extension" || event.text.startsWith("/")) return { action: "continue" };
			const verdict = await fire("UserPromptSubmit", { prompt: event.text, submitted_prompt: event.text }, ctx);
			if (verdict && (verdict.blocked || verdict.stop)) {
				ctx.ui.notify(
					`UserPromptSubmit hook blocked the prompt: ${verdict.reason ?? "No reason provided"}`,
					"warning",
				);
				return { action: "handled" };
			}
			if (verdict?.additionalContext) pendingContext.push(verdict.additionalContext);
			return { action: "continue" };
		});

		diffra.on("before_agent_start", (event) => {
			if (event.messageType !== "user" || pendingContext.length === 0) return undefined;
			const content = `<diffra:hook-context>\n${pendingContext.splice(0).join("\n")}\n</diffra:hook-context>`;
			return { message: { customType: CONTEXT_TYPE, content, display: false } };
		});

		diffra.on("tool_call", async (event, ctx) => {
			const input = event.input as Record<string, unknown>;
			const verdict = await fire(
				"PreToolUse",
				{ tool_name: event.toolName, tool_input: input, tool_use_id: event.toolCallId },
				ctx,
				event.toolName,
			);
			if (!verdict) return undefined;
			if (verdict.additionalContext) toolContext.set(event.toolCallId, verdict.additionalContext);
			if (verdict.stop)
				return {
					block: true,
					reason: `Stopped by PreToolUse hook: ${verdict.reason ?? "No reason provided"}`,
					terminate: true,
				};
			if (verdict.permission === "deny" || verdict.blocked) {
				return { block: true, reason: `Blocked by PreToolUse hook: ${verdict.reason ?? "No reason provided"}` };
			}
			if (verdict.permission === "ask") {
				const title = `PreToolUse hook asks to confirm ${event.toolName}`;
				const approved =
					ctx.hasUI &&
					(ctx.ui.approve
						? (
								await ctx.ui.approve(
									await createToolCallApproval(
										{
											title,
											toolName: event.toolName,
											toolCallId: event.toolCallId,
											input,
											cause: { kind: "hook", reason: verdict.reason },
											remember: undefined,
										},
										diffra.getSettings(),
										ctx,
									),
									{ signal: ctx.signal },
								)
							)?.kind === "once"
						: await ctx.ui.confirm(
								title,
								`${verdict.reason ? `${verdict.reason}\n\n` : ""}${JSON.stringify(input).slice(0, 500)}`,
							));
				if (!approved)
					return {
						block: true,
						reason: `The user denied this ${event.toolName} call after a PreToolUse hook asked.`,
					};
			}
			if (verdict.updatedInput) {
				// The replacement is the whole input, not a merge.
				for (const key of Object.keys(input)) delete input[key];
				Object.assign(input, verdict.updatedInput);
			}
			return undefined;
		});

		diffra.on("tool_result", async (event, ctx) => {
			const failed = event.isError;
			const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
			const verdict = await fire(
				failed ? "PostToolUseFailure" : "PostToolUse",
				failed
					? { tool_name: event.toolName, tool_input: event.input, tool_use_id: event.toolCallId, error: text }
					: {
							tool_name: event.toolName,
							tool_input: event.input,
							tool_use_id: event.toolCallId,
							tool_response: text,
						},
				ctx,
				event.toolName,
			);
			const contexts = [toolContext.get(event.toolCallId), verdict?.additionalContext].filter(
				(value): value is string => !!value,
			);
			toolContext.delete(event.toolCallId);
			if (verdict?.stop) {
				contexts.push(
					`Stopped by ${failed ? "PostToolUseFailure" : "PostToolUse"} hook: ${verdict.reason ?? "No reason provided"}`,
				);
				ctx.abort();
			}
			if (contexts.length === 0) return undefined;
			return { content: [...event.content, { type: "text" as const, text: `\n\n${contexts.join("\n\n")}` }] };
		});

		diffra.on("agent_before_settle", async (event, ctx) => {
			if (event.outcome === "error") {
				void fire(
					"StopFailure",
					{ error: "unknown", last_assistant_message: lastAssistantText(event.context.contextMessages) },
					ctx,
					"unknown",
				);
				return undefined;
			}
			const active = stopBlocks > 0;
			const verdict = await fire(
				"Stop",
				{ stop_hook_active: active, last_assistant_message: lastAssistantText(event.context.contextMessages) },
				ctx,
			);
			if (!verdict || !(verdict.blocked || verdict.stop)) {
				stopBlocks = 0;
				return undefined;
			}
			if (stopBlocks >= STOP_BLOCK_CAP) {
				ctx.ui.notify(
					`Stop hook blocked continuation ${stopBlocks} consecutive times; overriding and ending the turn.`,
					"warning",
				);
				stopBlocks = 0;
				return undefined;
			}
			stopBlocks++;
			return {
				continue: true,
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: CONTEXT_TYPE,
						content: verdict.reason ?? "A Stop hook asked to continue.",
						display: true,
					},
				],
			};
		});

		diffra.on("session_before_compact", async (event, ctx) => {
			const trigger = event.reason === "manual" ? "manual" : "auto";
			await fire("PreCompact", { trigger, custom_instructions: event.customInstructions ?? "" }, ctx, trigger);
		});

		diffra.on("session_compact", async (event, ctx) => {
			const trigger = event.reason === "manual" ? "manual" : "auto";
			await fire("PostCompact", { trigger, compact_summary: event.compactionEntry.summary }, ctx, trigger);
		});

		diffra.events.on(SUBAGENT_SCOPE_CHANNEL, (event) => {
			const ctx = ctxForBus;
			if (!ctx || !isSubagentScopeEvent(event)) return;
			if (event.kind === "start")
				void fire("SubagentStart", { agent_id: event.callId, agent_type: event.agentType }, ctx, event.agentType);
			else {
				void fire(
					"SubagentStop",
					{
						stop_hook_active: false,
						agent_id: event.callId,
						agent_type: event.agentType,
						last_assistant_message: event.lastMessage,
					},
					ctx,
					event.agentType,
				);
			}
		});

		diffra.registerCommand("hooks", {
			description: "List the configured hooks",
			handler: async (_args, ctx) => {
				reload(ctx);
				if (!enabled()) {
					ctx.ui.notify("Hooks are not enabled: disableAllHooks is true.", "info");
					return;
				}
				const lines = HOOK_EVENTS.flatMap((event) =>
					(table[event] ?? []).flatMap((group) => [
						`${event}${group.matcher ? ` [${group.matcher}]` : ""}${group.sequential ? " (sequential)" : ""}`,
						...group.hooks.map((hook) => `  ${describeHook(hook)}`),
					]),
				);
				ctx.ui.notify(lines.length === 0 ? "No hooks configured." : lines.join("\n"), "info");
			},
		});
	};
}

/** Fields every hook input has. */
function baseInput(diffra: ExtensionAPI, ctx: ExtensionContext, event: HookEventName): HookInput {
	return {
		hook_event_name: event,
		session_id: ctx.sessionManager.getSessionId(),
		transcript_path: ctx.sessionManager.getSessionFile() ?? "",
		cwd: ctx.cwd,
		timestamp: new Date().toISOString(),
		permission_mode: PERMISSION_MODES[diffra.getApprovalMode()],
	};
}

const PERMISSION_MODES: Record<ApprovalMode, string> = {
	plan: "plan",
	default: "default",
	"auto-edit": "auto_edit",
	auto: "auto",
	yolo: "yolo",
};

/** PreToolUse may replace the input of the next sequential hook; UserPromptSubmit context extends its prompt. */
function feedForward(event: HookEventName, input: HookInput, result: HookResult): HookInput {
	const output = result.kind === "success" ? result.output : undefined;
	const specific = output?.hookSpecificOutput;
	const updated = specific?.updatedInput;
	if (event === "PreToolUse" && typeof updated === "object" && updated !== null && !Array.isArray(updated)) {
		return { ...input, tool_input: updated };
	}
	if (event === "UserPromptSubmit" && typeof specific?.additionalContext === "string") {
		return { ...input, prompt: `${String(input.prompt ?? "")}\n\n${specific.additionalContext}` };
	}
	return input;
}

function lastAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		return message.content
			.filter(
				(part): part is { type: "text"; text: string } =>
					typeof part === "object" && part !== null && part.type === "text",
			)
			.map((part) => part.text)
			.join("");
	}
	return "";
}

function describeHook(hook: HookConfig): string {
	const target = hook.type === "command" ? hook.command : hook.type === "http" ? hook.url : hook.prompt;
	const flags = [
		`${hook.timeoutMs / 1000}s`,
		...(hook.type === "command" && hook.async ? ["async"] : []),
		...(hook.type === "http" && hook.once ? ["once"] : []),
	];
	return `${hook.name ? `${hook.name}: ` : ""}${hook.type} ${target} (${flags.join(", ")})`;
}

export default createHooksExtension();
