import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackgroundCommand } from "../../src/core/background-commands.ts";
import { type ApprovalDecision, decide, type PolicyCall } from "../../src/extensions/approval/policy.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

/** Prints its pid, then runs until it is killed. */
const SLEEPER_SCRIPT = 'console.log("pid:" + process.pid); setInterval(() => {}, 1000);';

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function pidsIn(output: string): number[] {
	return [...output.matchAll(/pid:(\d+)/g)].map((match) => Number(match[1]));
}

function toolResults(harness: Harness, toolName: string): ToolResultMessage[] {
	return harness.session.messages.filter(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === toolName,
	);
}

describe("background shell commands", () => {
	const harnesses: Harness[] = [];

	// Every process must be gone before the harness deletes its folder, which Windows refuses while a process runs in it.
	afterEach(async () => {
		const commands = harnesses.flatMap((harness) =>
			harness.session.getBackgroundCommands().map((command) => ({ harness, command })),
		);
		for (const { harness, command } of commands) harness.session.stopBackgroundCommand(command.id);
		await vi.waitFor(
			() => {
				for (const { harness, command } of commands) {
					expect(harness.session.getBackgroundCommands().find((c) => c.id === command.id)?.status).not.toBe(
						"running",
					);
					expect(pidsIn(harness.session.readBackgroundOutput(command.id) ?? "").filter(isAlive)).toEqual([]);
				}
			},
			{ timeout: 15_000 },
		);
		for (const { command } of commands) if (command.outputFile) rmSync(command.outputFile, { force: true });
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function setup(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
		const harness = await createHarness(options);
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "sleeper.js"), SLEEPER_SCRIPT);
		return harness;
	}

	/**
	 * Let the model start `command` in the background, then end its turn. `later` answers the turns that
	 * notifications start; they are queued first because a notification can arrive during the run.
	 */
	async function start(harness: Harness, command: string, later: string[] = []): Promise<BackgroundCommand> {
		harness.appendResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command, run_in_background: true }, { id: "call_start" })]),
			fauxAssistantMessage("started"),
			...later.map((text) => fauxAssistantMessage(text)),
		]);
		await harness.session.prompt("start it");
		const started = harness.session.getBackgroundCommands().at(-1);
		if (!started) throw new Error("No background command started");
		return started;
	}

	/** Wait until the command printed `count` pids. */
	async function waitForPids(harness: Harness, id: string, count: number): Promise<number[]> {
		let found: number[] = [];
		await vi.waitFor(
			() => {
				found = pidsIn(harness.session.readBackgroundOutput(id) ?? "");
				expect(found).toHaveLength(count);
			},
			{ timeout: 15_000 },
		);
		return found;
	}

	describe("starting", () => {
		it("returns a task id at once while the command keeps running", async () => {
			const harness = await setup();
			const command = await start(harness, "node sleeper.js");

			expect(command).toMatchObject({
				toolCallId: "call_start",
				command: "node sleeper.js",
				cwd: harness.tempDir,
				shell: "bash",
				status: "running",
				exitCode: null,
			});
			expect(command.id).toMatch(/^bash-[0-9a-f]{8}$/);
			const result = toolResults(harness, "bash")[0];
			expect(result.isError).toBeFalsy();
			expect(getMessageText(result)).toContain(`task_id: ${command.id}`);
			const end = harness.eventsOfType("tool_execution_end").find((event) => event.toolCallId === "call_start");
			expect(end?.result.structuredContent).toEqual({ task_id: command.id, output_file: command.outputFile });
			// The run ended while the command still runs.
			expect(harness.session.getBackgroundCommands()[0].status).toBe("running");
			expect(harness.eventsOfType("background_command_start")).toEqual([
				{ type: "background_command_start", command },
			]);
		});

		it("registers bash_output and task_stop with the first background command", async () => {
			const harness = await setup();
			const before = harness.session.getAllTools().map((tool) => tool.name);
			expect(before).not.toContain("bash_output");
			expect(before).not.toContain("task_stop");

			await start(harness, "node sleeper.js");
			expect(harness.session.getActiveToolNames()).toEqual(
				expect.arrayContaining(["bash", "bash_output", "task_stop"]),
			);
		});

		it("comes with bash_output and task_stop when --tools names only the shell tool", async () => {
			const harness = await setup({ allowedToolNames: ["read", "bash"] });
			await start(harness, "node sleeper.js");
			expect(harness.session.getActiveToolNames()).toEqual(
				expect.arrayContaining(["read", "bash", "bash_output", "task_stop"]),
			);
		});
	});

	describe("output", () => {
		it("streams output events and returns new output to bash_output", async () => {
			const harness = await setup();
			writeFileSync(
				join(harness.tempDir, "talker.js"),
				'console.log("first"); setTimeout(() => console.log("second"), 300); setInterval(() => {}, 1000);',
			);
			const command = await start(harness, "node talker.js");
			await vi.waitFor(
				() => {
					const streamed = harness
						.eventsOfType("background_command_output")
						.filter((event) => event.id === command.id)
						.map((event) => event.chunk)
						.join("");
					expect(streamed).toContain("first");
					expect(streamed).toContain("second");
				},
				{ timeout: 15_000 },
			);
			expect(harness.session.readBackgroundOutput(command.id)).toMatch(/first\r?\nsecond/);

			harness.appendResponses([
				fauxAssistantMessage([fauxToolCall("bash_output", { task_id: command.id })]),
				fauxAssistantMessage([fauxToolCall("bash_output", { task_id: command.id })]),
				fauxAssistantMessage("read"),
			]);
			await harness.session.prompt("read it");
			const [first, second] = toolResults(harness, "bash_output").map(getMessageText);
			expect(first).toContain('Background command "node talker.js" is running.');
			expect(first).toContain(`Output file: ${command.outputFile}`);
			expect(first).toMatch(/first\r?\nsecond/);
			expect(second).toContain("(no new output)");
		});

		it("lets the model read the output in the run that started the command", async () => {
			const harness = await setup();
			harness.appendResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "node sleeper.js", run_in_background: true })]),
				() =>
					fauxAssistantMessage([
						fauxToolCall("bash_output", { task_id: harness.session.getBackgroundCommands()[0].id }),
					]),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("start and read");
			await waitForPids(harness, harness.session.getBackgroundCommands()[0].id, 1);
			const result = toolResults(harness, "bash_output")[0];
			expect(result.isError).toBeFalsy();
			expect(getMessageText(result)).toContain('Background command "node sleeper.js" is running.');
		});

		it("keeps the full output in the output file", async () => {
			const harness = await setup();
			const command = await start(harness, "node -e \"console.log('to the file')\"", ["noted"]);
			await vi.waitFor(() => expect(harness.eventsOfType("background_command_end")).toHaveLength(1), {
				timeout: 15_000,
			});
			expect(readFileSync(command.outputFile ?? "", "utf-8")).toContain("to the file");
		});

		it("reports unknown task ids", async () => {
			const harness = await setup();
			await start(harness, "node sleeper.js");
			harness.appendResponses([
				fauxAssistantMessage([fauxToolCall("bash_output", { task_id: "bash-missing" })]),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("read it");
			const result = toolResults(harness, "bash_output")[0];
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain('No background command found with ID "bash-missing".');
		});
	});

	describe("notification", () => {
		it("tells the agent when a command exits by itself and starts a turn", async () => {
			const harness = await setup();
			writeFileSync(join(harness.tempDir, "fail.js"), "process.exit(3);");
			const command = await start(harness, "node fail.js", ["noted the exit"]);

			await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toContain("noted the exit"), {
				timeout: 15_000,
			});
			const notification = harness.session.messages.find((message) => message.role === "custom");
			const text = getMessageText(notification);
			expect(text).toContain(`<task-id>${command.id}</task-id>`);
			expect(text).toContain("<tool-use-id>call_start</tool-use-id>");
			expect(text).toContain("<status>exited</status>");
			expect(text).toContain(
				'Background command "node fail.js" exited with code 3. Read its output with bash_output.',
			);
			const ended = harness.eventsOfType("background_command_end")[0].command;
			expect(ended).toMatchObject({ id: command.id, status: "exited", exitCode: 3 });
			expect(ended.endedAt).toBeGreaterThanOrEqual(ended.startedAt);
		});
	});

	describe("stopping", () => {
		it("kills the process tree through task_stop without a notification", async () => {
			const harness = await setup();
			const command = await start(harness, "node sleeper.js & node sleeper.js & wait");
			const [first, second] = await waitForPids(harness, command.id, 2);

			harness.appendResponses([
				fauxAssistantMessage([fauxToolCall("task_stop", { task_id: command.id })]),
				fauxAssistantMessage("stopped"),
			]);
			await harness.session.prompt("stop it");
			expect(getMessageText(toolResults(harness, "task_stop")[0])).toContain(
				'Background command "node sleeper.js & node sleeper.js & wait" was stopped.',
			);
			expect(harness.session.getBackgroundCommands()[0]).toMatchObject({ status: "stopped", exitCode: null });
			await vi.waitFor(() => expect([isAlive(first), isAlive(second)]).toEqual([false, false]), {
				timeout: 15_000,
			});
			expect(harness.session.messages.some((message) => message.role === "custom")).toBe(false);
		});

		it("stops a command for the host and reports its end", async () => {
			const harness = await setup();
			const command = await start(harness, "node sleeper.js");
			const [pid] = await waitForPids(harness, command.id, 1);

			expect(harness.session.stopBackgroundCommand(command.id)).toBe(true);
			await vi.waitFor(() => expect(harness.eventsOfType("background_command_end")).toHaveLength(1), {
				timeout: 15_000,
			});
			expect(harness.eventsOfType("background_command_end")[0].command).toMatchObject({
				id: command.id,
				status: "stopped",
			});
			expect(harness.session.stopBackgroundCommand(command.id)).toBe(false);
			expect(harness.session.stopBackgroundCommand("bash-missing")).toBe(false);
			expect(harness.session.readBackgroundOutput("bash-missing")).toBeUndefined();
			await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 15_000 });
		});

		it("kills running commands when the session is disposed", async () => {
			const harness = await setup();
			const command = await start(harness, "node sleeper.js");
			const [pid] = await waitForPids(harness, command.id, 1);

			harness.session.dispose();
			await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 15_000 });
			await vi.waitFor(() => expect(harness.session.getBackgroundCommands()[0].status).toBe("stopped"), {
				timeout: 15_000,
			});
		});
	});
});

describe("approval of background commands", () => {
	const approvals = () => ({ tools: new Set<string>(), shellRoots: new Set<string>(), edits: false });
	const options = { cwd: process.cwd(), classifyAllShell: false };
	const check = (mode: "default" | "plan", toolName: string, input: Record<string, unknown>): ApprovalDecision => {
		const call: PolicyCall = { toolName, input, readOnlyHint: false, openWorldHint: false };
		return decide(mode, call, approvals(), options);
	};

	it("applies the shell rules to run_in_background and allows bash_output", () => {
		expect(check("default", "bash", { command: "npm run dev", run_in_background: true })).toMatchObject({
			kind: "ask",
			remember: { kind: "shell", roots: ["npm"] },
		});
		expect(check("plan", "bash", { command: "rm x", run_in_background: true }).kind).toBe("block");
		expect(check("default", "bash_output", { task_id: "bash-1" }).kind).toBe("allow");
		expect(check("plan", "bash_output", { task_id: "bash-1" }).kind).toBe("allow");
	});
});
