import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BackgroundCommand,
	type BackgroundCommandRun,
	BackgroundCommands,
} from "../src/core/background-commands.ts";

/** A command whose output and end the test drives. */
function controlledCommand() {
	const control: {
		write: (text: string) => void;
		finish: (exitCode: number | null) => void;
		fail: (error: Error) => void;
	} = { write: () => {}, finish: () => {}, fail: () => {} };
	const run: BackgroundCommandRun = (onData, signal) =>
		new Promise((resolve, reject) => {
			control.write = (text) => onData(Buffer.from(text));
			control.finish = (exitCode) => resolve({ exitCode });
			control.fail = reject;
			signal.addEventListener("abort", () => reject(new Error("aborted")));
		});
	return { run, control };
}

describe("BackgroundCommands", () => {
	const started: BackgroundCommand[] = [];

	afterEach(() => {
		vi.useRealTimers();
		for (const command of started.splice(0)) if (command.outputFile) rmSync(command.outputFile, { force: true });
	});

	function setup() {
		const outputs: Array<{ id: string; chunk: string }> = [];
		const ends: BackgroundCommand[] = [];
		const commands = new BackgroundCommands({
			onStart: () => {},
			onOutput: (id, chunk) => outputs.push({ id, chunk }),
			onEnd: (command) => ends.push(command),
		});
		const start = () => {
			const { run, control } = controlledCommand();
			const command = commands.start({ toolCallId: "call_1", command: "serve", cwd: "/w", shell: "bash" }, run);
			started.push(command);
			return { command, control };
		};
		return { commands, outputs, ends, start };
	}

	it("coalesces output into one event per interval", () => {
		vi.useFakeTimers();
		const { outputs, start } = setup();
		const { command, control } = start();
		control.write("a");
		control.write("b");
		expect(outputs).toEqual([]);
		vi.advanceTimersByTime(100);
		expect(outputs).toEqual([{ id: command.id, chunk: "ab" }]);
		control.finish(0);
	});

	it("drops the older half of a full buffer and counts what readNew missed", () => {
		const { commands, start } = setup();
		const { command, control } = start();
		control.write("x".repeat(600 * 1024));
		expect(commands.readTail(command.id)).toHaveLength(256 * 1024);
		const read = commands.readNew(command.id);
		expect(read?.droppedChars).toBe(600 * 1024 - 256 * 1024);
		expect(read?.output).toHaveLength(256 * 1024);
		control.write("next");
		expect(commands.readNew(command.id)).toMatchObject({ output: "next", droppedChars: 0 });
		control.finish(0);
	});

	it("settles exits, failures, missing exit codes, and stops", async () => {
		const { commands, ends, start } = setup();
		const exited = start();
		exited.control.finish(0);
		const failed = start();
		failed.control.fail(new Error("spawn failed"));
		const noCode = start();
		noCode.control.finish(null);
		const stopped = start();
		expect(commands.stop(stopped.command.id)).toBe(true);

		await vi.waitFor(() => expect(ends).toHaveLength(4));
		const byId = new Map(ends.map((command) => [command.id, command]));
		expect(byId.get(exited.command.id)).toMatchObject({ status: "exited", exitCode: 0 });
		expect(byId.get(failed.command.id)).toMatchObject({ status: "failed", error: "spawn failed" });
		expect(byId.get(noCode.command.id)).toMatchObject({
			status: "failed",
			error: "Command terminated without an exit code",
		});
		expect(byId.get(stopped.command.id)).toMatchObject({ status: "stopped", exitCode: null });
		expect(commands.stop(stopped.command.id)).toBe(false);
		expect(await commands.ended(exited.command.id)).toMatchObject({ status: "exited" });
	});

	it("kills running commands on dispose and reports nothing more", async () => {
		const { commands, outputs, ends, start } = setup();
		const { command, control } = start();
		commands.dispose();
		control.write("late");
		expect(await commands.ended(command.id)).toMatchObject({ status: "stopped" });
		expect(outputs).toEqual([]);
		expect(ends).toEqual([]);
	});
});
