import { fauxAssistantMessage, fauxToolCall } from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createTodoExtension } from "../../src/extensions/todo/index.ts";
import {
	getCurrentTodos,
	getStickyTodos,
	preserveTodoDependencies,
	type TodoItem,
	type TodoWriteDetails,
	validateTodos,
} from "../../src/extensions/todo/todos.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const todo = (id: string, status: TodoItem["status"] = "pending", blockedBy?: string[]): TodoItem => ({
	id,
	content: `task ${id}`,
	status,
	...(blockedBy ? { blockedBy } : {}),
});

describe("validateTodos", () => {
	it("accepts a valid list with dependencies", () => {
		expect(validateTodos([todo("1"), todo("2", "pending", ["1"])])).toBeUndefined();
	});

	it("rejects blank ids, blank content, and duplicate ids", () => {
		expect(validateTodos([{ ...todo("1"), id: " " }])).toBe(
			'Each todo must have a non-empty "id" string of at most 500 characters.',
		);
		expect(validateTodos([{ ...todo("1"), content: "  " }])).toBe(
			'Each todo must have a non-empty "content" string.',
		);
		expect(validateTodos([todo("1"), todo("1")])).toBe("Todo IDs must be unique within the array.");
	});

	it("rejects bad dependencies", () => {
		expect(validateTodos([todo("1", "pending", ["1"])])).toBe('Todo "1" must not depend on itself.');
		expect(validateTodos([todo("1", "pending", ["2", "2"]), todo("2")])).toBe(
			'Todo "1" must not contain duplicate blockedBy references.',
		);
		expect(validateTodos([todo("1", "pending", ["9"])])).toBe('Todo "1" references unknown dependency "9".');
		expect(validateTodos([todo("1", "pending", ["2"]), todo("2", "pending", ["1"])])).toBe(
			"Todo dependencies must not contain a cycle.",
		);
	});
});

describe("preserveTodoDependencies", () => {
	it("keeps omitted dependencies of an unfinished list and clears them with []", () => {
		const previous = [todo("1"), todo("2", "pending", ["1"]), todo("3", "pending", ["1"])];
		const next = preserveTodoDependencies(
			[todo("1", "completed"), todo("2"), { ...todo("3"), blockedBy: [] }],
			previous,
		);
		expect(next.map((item) => item.blockedBy)).toEqual([undefined, ["1"], []]);
	});

	it("drops edges to removed todos and does not preserve after a finished list", () => {
		const previous = [todo("1"), todo("2", "pending", ["1"])];
		expect(preserveTodoDependencies([todo("2")], previous)[0].blockedBy).toEqual([]);
		const finished = [todo("1", "completed"), todo("2", "completed", ["1"])];
		expect(preserveTodoDependencies([todo("1"), todo("2")], finished)[1].blockedBy).toBeUndefined();
	});

	it("falls back to the sent edges when preserved edges form a cycle", () => {
		const previous = [todo("a"), todo("b", "pending", ["a"]), todo("c", "pending", ["b"])];
		const next = preserveTodoDependencies([todo("a"), todo("b", "pending", ["c"]), todo("c")], previous);
		expect(next.map((item) => item.blockedBy)).toEqual([undefined, ["c"], undefined]);
	});
});

describe("todo_write tool", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(sessionManager?: SessionManager) {
		const harness = await createHarness({
			initialActiveToolNames: ["todo_write"],
			extensionFactories: [createTodoExtension()],
			sessionManager,
		});
		harnesses.push(harness);
		return harness;
	}

	const write = (todos: TodoItem[]) => fauxAssistantMessage([fauxToolCall("todo_write", { todos })]);

	it("is registered inactive", async () => {
		const harness = await createHarness({ extensionFactories: [createTodoExtension()] });
		harnesses.push(harness);
		expect(harness.session.getActiveToolNames()).not.toContain("todo_write");
		expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("todo_write");
	});

	it("stores the list, reports changes, and recognizes a no-op", async () => {
		const harness = await setup();
		harness.setResponses([
			write([todo("1", "in_progress"), todo("2")]),
			write([todo("1", "completed"), todo("2", "in_progress")]),
			write([todo("1", "completed"), todo("2", "in_progress")]),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("plan");

		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "todo_write",
		);
		expect(results).toHaveLength(3);
		const [first, second, third] = results.map((message) => message.details as TodoWriteDetails);
		expect(first.changes.created.map((item) => item.id)).toEqual(["1", "2"]);
		expect(second.changes.completed.map((item) => item.id)).toEqual(["1"]);
		expect(third.unchanged).toBe(true);
		const text = getToolResult(harness, "todo_write").content[0];
		expect(text.type === "text" && text.text).toContain("Todo list is already up to date.");
		expect(getCurrentTodos(harness.sessionManager.getBranch()).map((item) => item.status)).toEqual([
			"completed",
			"in_progress",
		]);
	});

	it("returns validation errors as tool errors without changing the list", async () => {
		const harness = await setup();
		harness.setResponses([write([todo("1"), todo("1")]), fauxAssistantMessage("done")]);
		await harness.session.prompt("plan");
		const result = getToolResult(harness, "todo_write");
		expect(result.isError).toBe(true);
		const text = result.content[0];
		expect(text.type === "text" && text.text).toContain("Todo IDs must be unique within the array.");
		expect(getCurrentTodos(harness.sessionManager.getBranch())).toEqual([]);
	});

	it("clears the list with an empty array", async () => {
		const harness = await setup();
		harness.setResponses([write([todo("1")]), write([]), fauxAssistantMessage("done")]);
		await harness.session.prompt("plan");
		const text = getToolResult(harness, "todo_write").content[0];
		expect(text.type === "text" && text.text).toContain("Todo list has been cleared.");
		expect(getCurrentTodos(harness.sessionManager.getBranch())).toEqual([]);
	});

	it("restores the list when the session is resumed", async () => {
		const sessionManager = SessionManager.inMemory();
		const first = await setup(sessionManager);
		first.setResponses([write([todo("1", "in_progress"), todo("2")]), fauxAssistantMessage("done")]);
		await first.session.prompt("plan");

		const resumed = await setup(sessionManager);
		resumed.setResponses([
			write([todo("1", "completed"), todo("2", "in_progress", ["1"])]),
			write([todo("1", "completed"), todo("2", "in_progress")]),
			fauxAssistantMessage("done"),
		]);
		await resumed.session.prompt("continue");
		// The second call omits blockedBy; the dependency from the first call of this run is kept.
		expect(getCurrentTodos(sessionManager.getBranch())).toEqual([
			todo("1", "completed"),
			todo("2", "in_progress", ["1"]),
		]);
	});

	it("shows the Current tasks panel during a run once the list scrolled up", async () => {
		initTheme("dark");
		const harness = await setup();
		const widgets: Array<string[] | undefined> = [];
		const errors: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				setWidget: (key: string, content: unknown) => {
					if (key === "todo") widgets.push(content as string[] | undefined);
				},
			}),
			onError: (error) => errors.push(error.error),
		});
		const list = [
			todo("1", "completed"),
			todo("2"),
			todo("3", "in_progress"),
			...["4", "5", "6", "7", "8"].map((id) => todo(id)),
		];
		harness.setResponses([write(list), write(list), fauxAssistantMessage("done")]);
		await harness.session.prompt("plan");

		expect(errors).toEqual([]);
		const shown = widgets.filter((content): content is string[] => content !== undefined);
		expect(shown.length).toBeGreaterThan(0);
		const panel = shown[0].join("\n");
		expect(panel).toContain("Current tasks");
		// In-progress first, numbered by list position, at most five rows, then a count of the rest.
		expect(panel.indexOf("task 3")).toBeLessThan(panel.indexOf("task 2"));
		expect(panel).toContain("3.");
		expect(panel).not.toContain("task 1");
		expect(panel).toContain("... and 2 more");
		// The run ended, so the panel is gone.
		expect(widgets.at(-1)).toBeUndefined();
	});

	it("hides the panel after a user message", () => {
		const sessionManager = SessionManager.inMemory();
		const harnessBranch = () => sessionManager.getBranch();
		sessionManager.appendMessage({ role: "user", content: "plan", timestamp: 0 });
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "1",
			toolName: "todo_write",
			content: [{ type: "text", text: "ok" }],
			details: { todos: [todo("1")], changes: { created: [], completed: [] }, unchanged: false },
			isError: false,
			timestamp: 0,
		});
		sessionManager.appendMessage({ role: "user", content: "a", timestamp: 0 });
		sessionManager.appendMessage({ role: "user", content: "b", timestamp: 0 });
		expect(getStickyTodos(harnessBranch())).toEqual([]);
	});
});
