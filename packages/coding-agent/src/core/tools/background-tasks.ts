/**
 * What the model sees of background tasks: `bash_output` reads background shell commands, `task_stop`
 * stops them and the background tasks of extensions, such as background subagents, and a
 * `<task-notification>` reports a command that ended by itself.
 */

import { Type } from "typebox";
import type { BackgroundCommand, BackgroundCommands } from "../background-commands.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail } from "./truncate.ts";

export const BASH_OUTPUT_TOOL_NAME = "bash_output";
export const TASK_STOP_TOOL_NAME = "task_stop";

/** `customType` of the message that reports a background command that ended by itself. */
export const BACKGROUND_COMMAND_NOTIFICATION_TYPE = "background-command-notification";

/**
 * Stops an extension's background task for `task_stop`: returns the model-facing result for an id of the
 * extension's tasks and `undefined` for other ids, and throws when that task already finished.
 */
export type TaskStopper = (taskId: string) => string | undefined;

const bashOutputSchema = Type.Object({
	task_id: Type.String({ description: "The task_id of a command started with run_in_background" }),
});

/** Create `bash_output`, which reads the output of the session's background commands. */
export function createBashOutputToolDefinition(
	commands: BackgroundCommands,
): ToolDefinition<typeof bashOutputSchema, undefined> {
	return {
		name: BASH_OUTPUT_TOOL_NAME,
		label: "bash_output",
		description: `Read the output a background shell command (started by bash or powershell with run_in_background) wrote since the last ${BASH_OUTPUT_TOOL_NAME} call for it, and its status: running, exited with its exit code, stopped, or failed. New output is truncated to its last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB; the full output stays in the command's output file. Call it when you need the output, for example to check that a dev server is ready; you need not poll for the command to end, a <task-notification> reports that.`,
		parameters: bashOutputSchema,
		async execute(_toolCallId, { task_id }) {
			const read = commands.readNew(task_id);
			if (!read) throw new Error(`No background command found with ID "${task_id}".`);
			const { command, droppedChars } = read;
			const truncation = truncateTail(read.output);
			const lines = [`Background command ${describeBackgroundCommand(command)}.`];
			if (command.outputFile) lines.push(`Output file: ${command.outputFile}`);
			lines.push("", truncation.content || "(no new output)");
			if (droppedChars > 0) {
				lines.push(
					"",
					`[${droppedChars} earlier characters of new output are no longer in memory; see the output file]`,
				);
			}
			if (truncation.truncated) {
				lines.push(
					"",
					`[Showing the last ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)}) of new output; see the output file for the rest]`,
				);
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: undefined };
		},
	};
}

const taskStopSchema = Type.Object({
	task_id: Type.String({ description: "The task_id of the background task to stop" }),
});

/** Create `task_stop`, which stops background commands and the background tasks of extensions. */
export function createTaskStopToolDefinition(
	commands: BackgroundCommands,
	getStoppers: () => readonly TaskStopper[],
): ToolDefinition<typeof taskStopSchema, undefined> {
	return {
		name: TASK_STOP_TOOL_NAME,
		label: "TaskStop",
		description:
			"Stop a background task by its ID. A shell command started with run_in_background is killed with its child processes before this returns. A background agent is cancelled; its final task-notification follows.",
		parameters: taskStopSchema,
		async execute(_toolCallId, { task_id }) {
			const ended = commands.ended(task_id);
			if (ended) {
				if (!commands.stop(task_id)) {
					throw new Error(`Background task "${task_id}" is not running (status: ${(await ended).status}).`);
				}
				return {
					content: [{ type: "text", text: `Background command ${describeBackgroundCommand(await ended)}.` }],
					details: undefined,
				};
			}
			for (const stop of getStoppers()) {
				const text = stop(task_id);
				if (text !== undefined) return { content: [{ type: "text", text }], details: undefined };
			}
			throw new Error(`No background task found with ID "${task_id}".`);
		},
	};
}

/** The `<task-notification>` the agent receives when a background command ended by itself. */
export function formatBackgroundCommandNotification(command: BackgroundCommand): string {
	return [
		"<task-notification>",
		`<task-id>${escapeXml(command.id)}</task-id>`,
		`<tool-use-id>${escapeXml(command.toolCallId)}</tool-use-id>`,
		`<status>${command.status}</status>`,
		`<summary>${escapeXml(`Background command ${describeBackgroundCommand(command)}. Read its output with ${BASH_OUTPUT_TOOL_NAME}.`)}</summary>`,
		...(command.outputFile ? [`<output-file>${escapeXml(command.outputFile)}</output-file>`] : []),
		"</task-notification>",
	].join("\n");
}

/** The command and its state in a few words, such as `"npm run dev" exited with code 1`. */
export function describeBackgroundCommand(command: BackgroundCommand): string {
	return `${commandLabel(command)} ${describeStatus(command)}`;
}

/** The command's first line, quoted and cut to 80 characters. */
export function commandLabel(command: BackgroundCommand): string {
	const text = command.command.trim();
	const firstLine = text.split(/\r?\n/, 1)[0];
	const cut = firstLine.length > 80 || firstLine.length < text.length;
	return `"${cut ? `${firstLine.slice(0, 80)}…` : firstLine}"`;
}

function describeStatus(command: BackgroundCommand): string {
	switch (command.status) {
		case "running":
			return "is running";
		case "exited":
			return `exited with code ${command.exitCode}`;
		case "stopped":
			return "was stopped";
		case "failed":
			return `failed: ${command.error}`;
	}
}

function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
