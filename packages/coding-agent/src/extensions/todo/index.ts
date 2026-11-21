/**
 * The `todo_write` tool and the "Current tasks" panel as an extension. The CLI loads it as a built-in
 * extension; SDK users add `createTodoExtension()` to their extension factories.
 *
 * `todo_write` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`. While a run is in progress, the panel above the editor lists the unfinished
 * todos of the latest list once the list has scrolled up in the chat.
 */

import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { getStickyTodos, TODO_WRITE_TOOL_NAME } from "./todos.ts";
import { createTodoWriteToolDefinition, formatTodoLine } from "./tool.ts";

const WIDGET_KEY = "todo";
const MAX_PANEL_TODOS = 5;

/** Create the extension that registers `todo_write` and shows the "Current tasks" panel. */
export function createTodoExtension(): ExtensionFactory {
	return (diffra) => {
		diffra.registerTool(createTodoWriteToolDefinition());
		let running = false;

		const updatePanel = (ctx: ExtensionContext) => {
			if (!ctx.hasUI) return;
			const todos =
				running && diffra.getActiveTools().includes(TODO_WRITE_TOOL_NAME)
					? getStickyTodos(ctx.sessionManager.getBranch())
					: [];
			if (todos.length === 0) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				return;
			}
			const theme = ctx.ui.theme;
			const width = String(todos.reduce((max, { number }) => Math.max(max, number), 0)).length + 1;
			const lines = [theme.fg("muted", theme.bold("Current tasks"))];
			for (const { todo, number } of todos.slice(0, MAX_PANEL_TODOS)) {
				lines.push(`${theme.fg("muted", `${number}.`.padEnd(width))} ${formatTodoLine(todo, theme)}`);
			}
			if (todos.length > MAX_PANEL_TODOS) {
				lines.push(theme.fg("muted", `${" ".repeat(width)} ... and ${todos.length - MAX_PANEL_TODOS} more`));
			}
			ctx.ui.setWidget(WIDGET_KEY, lines);
		};

		diffra.on("agent_start", (_event, ctx) => {
			running = true;
			updatePanel(ctx);
		});
		diffra.on("turn_end", (_event, ctx) => updatePanel(ctx));
		diffra.on("agent_end", (_event, ctx) => {
			running = false;
			updatePanel(ctx);
		});
		diffra.on("session_start", (_event, ctx) => {
			running = false;
			updatePanel(ctx);
		});
	};
}

export default createTodoExtension();
