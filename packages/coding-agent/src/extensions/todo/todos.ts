/**
 * The todo list of `todo_write`: its items, their validation, and the list stored on the session branch.
 *
 * Each `todo_write` result keeps the full list in its `details`, so the current list is the one in the
 * latest result on the active branch. It survives resume and follows `/tree` and fork.
 */

import type { SessionEntry } from "../../core/session-manager.ts";

export const TODO_WRITE_TOOL_NAME = "todo_write";

export type TodoStatus = "pending" | "in_progress" | "completed";

/** A todo. A type alias, not an interface, so it is JSON data for session entries. */
export type TodoItem = {
	id: string;
	content: string;
	status: TodoStatus;
	/** Ids of todos in the same list that must be completed first. */
	blockedBy?: string[];
};

/** `details` of a successful `todo_write` result. */
export type TodoWriteDetails = {
	todos: TodoItem[];
	/** Todos added by this call, and todos this call marked completed. */
	changes: { created: TodoItem[]; completed: TodoItem[] };
	/** The call left the list as it was. */
	unchanged: boolean;
};

/** Longest todo id, enforced by the tool's parameter schema. */
export const MAX_TODO_ID_LENGTH = 500;
const CYCLE_ERROR = "Todo dependencies must not contain a cycle.";

/**
 * Check what the parameter schema cannot: blank ids and content, duplicate ids, and dependencies.
 * Returns the problem, or undefined when the list is valid.
 */
export function validateTodos(todos: readonly TodoItem[]): string | undefined {
	for (const todo of todos) {
		if (todo.id.trim() === "") {
			return `Each todo must have a non-empty "id" string of at most ${MAX_TODO_ID_LENGTH} characters.`;
		}
		if (todo.content.trim() === "") return 'Each todo must have a non-empty "content" string.';
		if (todo.blockedBy?.some((id) => id.trim() === "")) {
			return `Each todo "blockedBy" value must be an array of non-empty Todo IDs of at most ${MAX_TODO_ID_LENGTH} characters.`;
		}
	}
	const ids = new Set(todos.map((todo) => todo.id));
	if (ids.size !== todos.length) return "Todo IDs must be unique within the array.";
	for (const todo of todos) {
		const dependencies = todo.blockedBy ?? [];
		if (new Set(dependencies).size !== dependencies.length) {
			return `Todo "${todo.id}" must not contain duplicate blockedBy references.`;
		}
		if (dependencies.includes(todo.id)) return `Todo "${todo.id}" must not depend on itself.`;
		const unknown = dependencies.find((id) => !ids.has(id));
		if (unknown !== undefined) return `Todo "${todo.id}" references unknown dependency "${unknown}".`;
	}
	return hasDependencyCycle(todos) ? CYCLE_ERROR : undefined;
}

/** Kahn's algorithm: the dependencies are acyclic when every todo can be ordered after its blockers. */
function hasDependencyCycle(todos: readonly TodoItem[]): boolean {
	const remaining = new Map(todos.map((todo) => [todo.id, todo.blockedBy?.length ?? 0]));
	const dependents = new Map<string, string[]>();
	for (const todo of todos) {
		for (const blocker of todo.blockedBy ?? [])
			dependents.set(blocker, [...(dependents.get(blocker) ?? []), todo.id]);
	}
	const ordered = todos.filter((todo) => remaining.get(todo.id) === 0).map((todo) => todo.id);
	for (let index = 0; index < ordered.length; index++) {
		for (const dependent of dependents.get(ordered[index]) ?? []) {
			const count = (remaining.get(dependent) ?? 1) - 1;
			remaining.set(dependent, count);
			if (count === 0) ordered.push(dependent);
		}
	}
	return ordered.length !== todos.length;
}

/**
 * Keep the dependencies of todos the model resent without `blockedBy` while the previous list is still
 * unfinished, so updating statuses does not drop them. `blockedBy: []` still clears them. Edges to todos
 * the update removes are dropped, and when the kept edges would form a cycle the list is used as sent.
 */
export function preserveTodoDependencies(todos: readonly TodoItem[], previous: readonly TodoItem[]): TodoItem[] {
	if (!previous.some((todo) => todo.status !== "completed")) return [...todos];
	const previousById = new Map(previous.map((todo) => [todo.id, todo]));
	const ids = new Set(todos.map((todo) => todo.id));
	let preserved = false;
	const result = todos.map((todo) => {
		if (todo.blockedBy !== undefined) return todo;
		const blockedBy = previousById.get(todo.id)?.blockedBy?.filter((id) => ids.has(id));
		if (blockedBy === undefined) return todo;
		preserved = true;
		return { ...todo, blockedBy };
	});
	if (preserved && validateTodos(result) === CYCLE_ERROR) return [...todos];
	return result;
}

/** Todos added by `next`, and todos `next` marks completed that were not completed before. */
export function detectTodoChanges(
	previous: readonly TodoItem[],
	next: readonly TodoItem[],
): TodoWriteDetails["changes"] {
	const previousById = new Map(previous.map((todo) => [todo.id, todo]));
	return {
		created: next.filter((todo) => !previousById.has(todo.id)),
		completed: next.filter((todo) => {
			const before = previousById.get(todo.id);
			return todo.status === "completed" && before !== undefined && before.status !== "completed";
		}),
	};
}

/** Whether two lists hold the same todos in the same order. */
export function sameTodos(a: readonly TodoItem[], b: readonly TodoItem[]): boolean {
	return JSON.stringify(a.map(normalizeTodo)) === JSON.stringify(b.map(normalizeTodo));
}

function normalizeTodo(todo: TodoItem): unknown[] {
	return [todo.id, todo.content, todo.status, todo.blockedBy ?? null];
}

/** The latest successful `todo_write` result on `branch`, with its index, or undefined when there is none. */
export function findLatestTodoWrite(
	branch: readonly SessionEntry[],
	options: { skipUnchanged: boolean },
): { index: number; details: TodoWriteDetails } | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "toolResult" || message.toolName !== TODO_WRITE_TOOL_NAME || message.isError) continue;
		const details = message.details as TodoWriteDetails | undefined;
		if (!details || (options.skipUnchanged && details.unchanged)) continue;
		return { index, details };
	}
	return undefined;
}

/** The current todo list: the list of the latest `todo_write` result on `branch`. */
export function getCurrentTodos(branch: readonly SessionEntry[]): TodoItem[] {
	return findLatestTodoWrite(branch, { skipUnchanged: false })?.details.todos ?? [];
}

/** Messages that must follow a todo list before the panel shows it, so it does not repeat the inline result. */
const MIN_MESSAGES_AFTER_TODO_WRITE = 2;
const STATUS_ORDER: Record<TodoStatus, number> = { in_progress: 0, pending: 1, completed: 2 };

/**
 * The list the "Current tasks" panel shows during a run: the latest changed list, unless it is still
 * near the bottom of the chat, a user message came after it, or every todo is completed. Unfinished
 * todos come first in-progress, then pending, each with its position in the full list.
 */
export function getStickyTodos(branch: readonly SessionEntry[]): Array<{ todo: TodoItem; number: number }> {
	const latest = findLatestTodoWrite(branch, { skipUnchanged: true });
	if (!latest) return [];
	const after = branch.slice(latest.index + 1).filter((entry) => entry.type === "message");
	if (after.length < MIN_MESSAGES_AFTER_TODO_WRITE) return [];
	if (after.some((entry) => entry.type === "message" && entry.message.role === "user")) return [];
	return latest.details.todos
		.map((todo, index) => ({ todo, number: index + 1 }))
		.filter(({ todo }) => todo.status !== "completed")
		.sort((a, b) => STATUS_ORDER[a.todo.status] - STATUS_ORDER[b.todo.status] || a.number - b.number);
}
