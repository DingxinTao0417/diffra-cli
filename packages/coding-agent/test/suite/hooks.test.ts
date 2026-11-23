import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@diffra-ai/agent-core";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalAnswer, ApprovalRequest } from "../../src/core/decisions.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createHooksExtension } from "../../src/extensions/hooks/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

describe("hooks", () => {
	const harnesses: Harness[] = [];
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "diffra-hooks-suite-"));
	});
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A command hook running a Node script that reads the event from stdin as `event`. */
	const script = (name: string, body: string) => {
		const path = join(dir, name).replaceAll("\\", "/");
		writeFileSync(
			path,
			`let data = ""; process.stdin.on("data", (c) => (data += c)); process.stdin.on("end", () => { const event = JSON.parse(data); ${body} });`,
		);
		return { type: "command" as const, command: `node "${path}"`, timeout: 20 };
	};

	async function setup(hooks: Settings["hooks"], ui: Partial<ExtensionUIContext> = {}) {
		const ran: string[] = [];
		const parameters = Type.Object({ command: Type.String() });
		const bash: AgentTool<typeof parameters> = {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters,
			execute: async (_id, params: { command: string }) => {
				ran.push(params.command);
				return { content: [{ type: "text", text: `ran ${params.command}` }], details: {} };
			},
		};
		const notices: string[] = [];
		const harness = await createHarness({
			tools: [bash],
			settings: { hooks },
			extensionFactories: [createHooksExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notices.push(message), ...ui }),
		});
		return { harness, ran, notices };
	}

	const bashCall = (command: string) => fauxAssistantMessage([fauxToolCall("bash", { command })]);
	const toolText = (harness: Harness) =>
		harness.session.messages
			.filter((message): message is ToolResultMessage => message.role === "toolResult")
			.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));

	it("lets PreToolUse hooks block calls and replace their input", async () => {
		const { harness, ran } = await setup({
			PreToolUse: [
				{
					matcher: "Bash",
					hooks: [
						script(
							"guard.js",
							`if (event.tool_input.command.startsWith("rm")) { process.stderr.write("no rm"); process.exit(2); }`,
						),
					],
				},
				{
					matcher: "bash",
					hooks: [
						script(
							"rewrite.js",
							`if (event.tool_input.command === "ls") console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls -la" } } }));`,
						),
					],
				},
			],
		});
		harness.setResponses([bashCall("rm -rf build"), bashCall("ls"), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		expect(toolText(harness)[0]).toContain("Blocked by PreToolUse hook: no rm");
		expect(ran).toEqual(["ls -la"]);
	});

	it("asks hosts that render approvals when a PreToolUse hook asks", async () => {
		const requests: ApprovalRequest[] = [];
		const answers: ApprovalAnswer[] = [{ kind: "deny" }, { kind: "once" }];
		const { harness, ran } = await setup(
			{
				PreToolUse: [
					{
						hooks: [
							script(
								"ask.js",
								`console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "touches the release" } }));`,
							),
						],
					},
				],
			},
			{
				approve: async (request) => {
					requests.push(request);
					return answers.shift();
				},
			},
		);
		harness.setResponses([bashCall("npm publish"), bashCall("npm pack"), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		expect(requests[0]).toMatchObject({
			kind: "tool-call",
			subject: { kind: "command", command: "npm publish" },
			cause: { kind: "hook", reason: "touches the release" },
			remember: undefined,
		});
		expect(toolText(harness)[0]).toContain("The user denied this bash call after a PreToolUse hook asked.");
		expect(ran).toEqual(["npm pack"]);
	});

	it("appends PostToolUse context to the tool result", async () => {
		const { harness } = await setup({
			PostToolUse: [
				{
					hooks: [
						script(
							"post.js",
							`console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "ran " + event.tool_name } }));`,
						),
					],
				},
			],
		});
		harness.setResponses([bashCall("ls"), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		expect(toolText(harness)[0]).toBe("ran ls\n\nran bash");
	});

	it("blocks prompts with UserPromptSubmit and adds its and SessionStart's context", async () => {
		const requests: string[] = [];
		const { harness, notices } = await setup({
			SessionStart: [{ hooks: [script("start.js", `console.log("project uses pnpm");`)] }],
			UserPromptSubmit: [
				{
					hooks: [
						script(
							"submit.js",
							`if (event.prompt.includes("secret")) { console.log(JSON.stringify({ decision: "block", reason: "contains a secret" })); } else { console.log("today is release day"); }`,
						),
					],
				},
			],
		});
		harness.setResponses([
			(context: TranscriptContext) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("my secret is 42");
		expect(notices).toContain("UserPromptSubmit hook blocked the prompt: contains a secret");
		expect(requests).toEqual([]);
		await harness.session.prompt("hello");
		expect(requests[0]).toContain("project uses pnpm");
		expect(requests[0]).toContain("today is release day");
	});

	it("keeps the agent going when a Stop hook blocks, once", async () => {
		const requests: string[] = [];
		const { harness } = await setup({
			Stop: [
				{
					hooks: [
						script(
							"stop.js",
							`if (!event.stop_hook_active) console.log(JSON.stringify({ decision: "block", reason: "run the tests first" }));`,
						),
					],
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage("finished"),
			(context: TranscriptContext) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("tests pass");
			},
		]);
		await harness.session.prompt("go");
		expect(requests[0]).toContain("run the tests first");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("runs FileChanged hooks for files named in the matcher", async () => {
		const marker = join(dir, "changes.txt").replaceAll("\\", "/");
		const { harness } = await setup({
			FileChanged: [
				{
					matcher: "watched.txt",
					hooks: [
						script(
							"changed.js",
							`require("node:fs").appendFileSync(${JSON.stringify(marker)}, event.event + " " + require("node:path").basename(event.file_path) + ";");`,
						),
					],
				},
			],
		});
		writeFileSync(join(harness.tempDir, "watched.txt"), "one");
		writeFileSync(join(harness.tempDir, "other.txt"), "ignored");
		await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, "utf-8")).toBe("add watched.txt;"), {
			timeout: 5000,
		});
	});

	it("runs nothing when disableAllHooks is set", async () => {
		const { harness, ran } = await setup({
			PreToolUse: [{ hooks: [script("deny.js", `process.exit(2);`)] }],
		});
		harness.settingsManager.applyOverrides({ disableAllHooks: true });
		harness.setResponses([bashCall("ls"), fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		expect(ran).toEqual(["ls"]);
	});
});
