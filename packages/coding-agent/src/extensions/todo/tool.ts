/**
 * The `todo_write` tool: the model replaces the whole todo list with each call, and the result shows
 * the list with a status marker per todo.
 */

import { Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import { StringEnum } from "../../core/extensions/diffra-ai-extension-view.ts";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import {
	detectTodoChanges,
	getCurrentTodos,
	MAX_TODO_ID_LENGTH,
	preserveTodoDependencies,
	sameTodos,
	TODO_WRITE_TOOL_NAME,
	type TodoItem,
	type TodoStatus,
	type TodoWriteDetails,
	validateTodos,
} from "./todos.ts";

const todoWriteSchema = Type.Object({
	todos: Type.Array(
		Type.Object(
			{
				content: Type.String({ minLength: 1 }),
				status: StringEnum(["pending", "in_progress", "completed"] as const),
				id: Type.String({ maxLength: MAX_TODO_ID_LENGTH }),
				blockedBy: Type.Optional(
					Type.Array(Type.String({ maxLength: MAX_TODO_ID_LENGTH }), {
						description:
							"Todo IDs that must be completed before this item. Updates of an unfinished list keep the dependencies of todos sent without blockedBy; use [] to remove them.",
					}),
				),
			},
			{ additionalProperties: false },
		),
		{ description: "The updated todo list" },
	),
});

const DESCRIPTION = `Use this tool to create and manage a user-visible task list when explicit progress tracking improves clarity.

## When to Use This Tool
Use it for work that is complex, ambiguous, or multi-phase; has several independent outcomes or important dependencies; benefits from checkpoints; or when the user explicitly asks for a todo list.

Do not use it for simple or single-step work, purely conversational or informational requests, or tasks you can answer or complete directly, unless the user explicitly asks for a todo list.

## Planning with Todos
Keep the list short and outcome-oriented: a few meaningful, logically ordered, verifiable steps. Do not create a separate todo for every error, file, command, or minor edit.

Use blockedBy only for real dependencies. Reference IDs from the same list and keep independent work unblocked.

Keep at most one task in_progress. Keep statuses current, mark finished work completed, revise the list when the scope or approach changes, and remove items that are no longer relevant. Do not mark incomplete or blocked work completed.`;

/** Create the `todo_write` tool. It reads the current list from the session branch of each call. */
export function createTodoWriteToolDefinition(): ToolDefinition<typeof todoWriteSchema, TodoWriteDetails> {
	return {
		name: TODO_WRITE_TOOL_NAME,
		label: "TodoWrite",
		description: DESCRIPTION,
		promptSnippet: "Create and update a user-visible task list for multi-step work",
		promptGuidelines: [
			"Track complex, ambiguous, or multi-step work with todo_write; skip it for simple tasks unless the user explicitly asks for a plan.",
			"Keep at most one todo in_progress; when several todos finish together, update their statuses in one todo_write call.",
			"Do not repeat the full todo list in prose after calling todo_write; briefly mention only important context or the next step.",
		],
		parameters: todoWriteSchema,
		defaultActive: false,
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const previous = getCurrentTodos(ctx.sessionManager.getBranch());
			const todos = preserveTodoDependencies(params.todos, previous);
			const problem = validateTodos(todos);
			if (problem) throw new Error(problem);
			if (sameTodos(previous, todos)) {
				return {
					content: [
						{
							type: "text",
							text: "Todo list is already up to date. No changes were needed.\n\n<system-reminder>\nYour todo list was not modified because it is already current. Continue with your existing tasks.\n</system-reminder>",
						},
					],
					details: { todos, changes: { created: [], completed: [] }, unchanged: true },
				};
			}
			const details: TodoWriteDetails = { todos, changes: detectTodoChanges(previous, todos), unchanged: false };
			const text =
				todos.length === 0
					? "Todo list has been cleared.\n\n<system-reminder>\nYour todo list is now empty. DO NOT mention this explicitly to the user. You have no pending tasks in your todo list.\n</system-reminder>"
					: `Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable\n\n<system-reminder>\nYour todo list has changed. DO NOT mention this explicitly to the user. Here are the latest contents of your todo list:\n\n${JSON.stringify(todos)}. Continue on with the tasks at hand if applicable.\n</system-reminder>`;
			return { content: [{ type: "text", text }], details };
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const count = args.todos?.length;
			const summary =
				count === undefined ? "" : ` ${theme.fg("muted", `${count} ${count === 1 ? "todo" : "todos"}`)}`;
			text.setText(`${theme.fg("toolTitle", theme.bold(TODO_WRITE_TOOL_NAME))}${summary}`);
			return text;
		},
		renderResult(result, _options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details;
			if (context.isError || !details) {
				const output = result.content.find((part) => part.type === "text")?.text ?? "";
				text.setText(`\n${theme.fg("error", output)}`);
			} else if (details.todos.length === 0) {
				text.setText(`\n${theme.fg("muted", "Todo list cleared")}`);
			} else {
				text.setText(`\n${details.todos.map((todo) => formatTodoLine(todo, theme)).join("\n")}`);
			}
			return text;
		},
	};
}

export const TODO_STATUS_MARKERS: Record<TodoStatus, string> = { pending: "○", in_progress: "◐", completed: "●" };

/** One todo as a styled line: its status marker and content, completed todos struck through. */
export function formatTodoLine(todo: TodoItem, theme: Theme): string {
	const marker = TODO_STATUS_MARKERS[todo.status];
	if (todo.status === "completed") return theme.fg("muted", `${marker} ${theme.strikethrough(todo.content)}`);
	if (todo.status === "in_progress") return theme.fg("success", `${marker} ${todo.content}`);
	return theme.fg("toolOutput", `${marker} ${todo.content}`);
}
