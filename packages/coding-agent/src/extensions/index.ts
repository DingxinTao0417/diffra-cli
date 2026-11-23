import type { InlineExtension } from "../core/extensions/types.ts";
import agentsExtension from "./agents/index.ts";
import approvalExtension from "./approval/index.ts";
import codemodeExtension from "./codemode/index.ts";
import cronExtension from "./cron/index.ts";
import goalsExtension from "./goals/index.ts";
import hooksExtension from "./hooks/index.ts";
import llamaExtension from "./llama/index.ts";
import lspExtension from "./lsp/index.ts";
import mcpExtension from "./mcp/index.ts";
import memoryExtension from "./memory/index.ts";
import questionsExtension from "./questions/index.ts";
import skillsExtension from "./skills/index.ts";
import todoExtension from "./todo/index.ts";
import toolSearchExtension from "./tool-search/index.ts";
import webFetchExtension from "./web-fetch/index.ts";
import webSearchExtension from "./web-search/index.ts";
import worktreeExtension from "./worktree/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Hooks load before approval, so PreToolUse hooks run before permission checks.
	{ name: "hooks", factory: hooksExtension, builtin: true },
	// Not replaceable: approval modes guard every tool call, so another extension's `/plan` must not remove them.
	{ name: "approval", factory: approvalExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, `todo_write`, `ask_user_question`, `web_fetch`,
	// `web_search`, `agent`, `/goal`, `/loop`, `enter_worktree`, or `/mcp` (such as a third-party MCP
	// extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	{ name: "todo", factory: todoExtension, replaceable: true, builtin: true },
	{ name: "questions", factory: questionsExtension, replaceable: true, builtin: true },
	{ name: "web-fetch", factory: webFetchExtension, replaceable: true, builtin: true },
	{ name: "web-search", factory: webSearchExtension, replaceable: true, builtin: true },
	{ name: "agents", factory: agentsExtension, replaceable: true, builtin: true },
	{ name: "memory", factory: memoryExtension, replaceable: true, builtin: true },
	{ name: "goals", factory: goalsExtension, replaceable: true, builtin: true },
	{ name: "cron", factory: cronExtension, replaceable: true, builtin: true },
	{ name: "worktree", factory: worktreeExtension, replaceable: true, builtin: true },
	{ name: "lsp", factory: lspExtension, replaceable: true, builtin: true },
	{ name: "skills", factory: skillsExtension, replaceable: true, builtin: true },
];
