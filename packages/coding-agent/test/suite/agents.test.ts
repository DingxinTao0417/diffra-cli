import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@diffra-ai/agent-core";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createAgentsExtension } from "../../src/extensions/agents/index.ts";
import { createApprovalExtension } from "../../src/extensions/approval/index.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

type Step = AssistantMessage | ((context: TranscriptContext) => AssistantMessage);

function stubTools(ran: string[]): AgentTool[] {
	const make = (name: string): AgentTool => ({
		name,
		label: name,
		description: name,
		parameters: Type.Object({ path: Type.Optional(Type.String()), command: Type.Optional(Type.String()) }),
		execute: async (_id, params) => {
			ran.push(`${name}:${JSON.stringify(params)}`);
			return { content: [{ type: "text", text: `${name} ran` }], details: {} };
		},
	});
	return ["read", "bash", "edit", "write"].map(make);
}

const isChild = (context: TranscriptContext) =>
	getCurrentSystemPrompt(context.messages).includes("You operate in non-interactive mode");

describe("subagents", () => {
	const harnesses: Harness[] = [];
	let agentDir: string;
	beforeEach(() => {
		initTheme("dark");
		agentDir = mkdtempSync(join(tmpdir(), "diffra-agents-suite-"));
		vi.stubEnv("DIFFRA_CODING_AGENT_DIR", agentDir);
	});
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function setup(options: { settings?: Partial<Settings>; approval?: boolean } = {}) {
		const ran: string[] = [];
		const parent: Step[] = [];
		const child: Step[] = [];
		const childRequests: TranscriptContext[] = [];
		const harness = await createHarness({
			tools: stubTools(ran),
			settings: options.settings,
			extensionFactories: [createAgentsExtension(), ...(options.approval ? [createApprovalExtension()] : [])],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		const dispatch = (context: TranscriptContext) => {
			const fromChild = isChild(context);
			if (fromChild) childRequests.push(context);
			const step = (fromChild ? child : parent).shift() ?? fauxAssistantMessage("(no more steps)");
			return typeof step === "function" ? step(context) : step;
		};
		harness.setResponses(Array.from({ length: 40 }, () => dispatch));
		return { harness, ran, parent, child, childRequests };
	}

	const agentCall = (args: Record<string, string | boolean>) => fauxAssistantMessage([fauxToolCall("agent", args)]);
	const agentResult = (harness: Harness) =>
		harness.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "agent",
		);
	const text = (message: ToolResultMessage | undefined) =>
		message?.content.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";

	it("runs a foreground subagent with its own context and narrowed tools", async () => {
		const { harness, ran, parent, child, childRequests } = await setup();
		parent.push(
			agentCall({
				description: "find x",
				prompt: "Find where x is defined",
				subagent_type: "explore",
				run_in_background: false,
			}),
			fauxAssistantMessage("done"),
		);
		child.push(
			fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" })]),
			fauxAssistantMessage("x is defined in a.ts"),
		);
		await harness.session.prompt("go");

		const result = agentResult(harness);
		expect(text(result)).toBe("x is defined in a.ts");
		expect(result?.details).toMatchObject({
			agentType: "Explore",
			status: "completed",
			progress: { toolUses: 1, turns: 2 },
		});
		expect(ran).toEqual(['read:{"path":"a.ts"}']);
		// The child starts from its own prompt, not the parent's history, and gets Explore's tools that the parent can call.
		const prompt = getCurrentSystemPrompt(childRequests[0].messages);
		expect(prompt).toContain("You are a file search specialist.");
		expect(prompt).toContain(`Working directory: ${harness.tempDir}`);
		expect(JSON.stringify(childRequests[0].messages)).not.toContain('"go"');
		expect(
			getCurrentTools(childRequests[0].messages)
				.map((tool) => tool.name)
				.sort(),
		).toEqual(["bash", "read"]);
		expect(result?.usage).toBeDefined();
	});

	it("reports unknown agent types", async () => {
		const { harness, parent } = await setup();
		parent.push(agentCall({ description: "d", prompt: "p", subagent_type: "nobody" }), fauxAssistantMessage("done"));
		await harness.session.prompt("go");
		expect(agentResult(harness)?.isError).toBe(true);
		expect(text(agentResult(harness))).toContain(
			'Subagent "nobody" not found. Available subagents: general-purpose, Explore',
		);
	});

	it("runs in the background by default and reports back with a task notification", async () => {
		const { harness, parent, child } = await setup();
		parent.push(
			agentCall({ description: "background job", prompt: "work" }),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("got the result"),
		);
		child.push(fauxAssistantMessage("background answer"));
		await harness.session.prompt("go");
		expect(text(agentResult(harness))).toContain("Background agent launched successfully.");
		expect(agentResult(harness)?.details).toMatchObject({ status: "background" });

		await vi.waitFor(() => {
			const notification = harness.session.messages.find((message) => message.role === "custom");
			expect(JSON.stringify(notification)).toContain("<result>background answer</result>");
			expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant" });
			expect(JSON.stringify(harness.session.messages.at(-1))).toContain("got the result");
		});
		const notification = harness.session.messages.find((message) => message.role === "custom");
		expect(JSON.stringify(notification)).toContain("<status>completed</status>");
		expect(JSON.stringify(notification)).toContain("<all-terminal>true</all-terminal>");
	});

	it("stops at the definition's turn limit", async () => {
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		writeFileSync(
			join(agentDir, "agents", "limited.md"),
			"---\nname: limited\ndescription: Stops early\nmaxTurns: 1\n---\n\nYou do one thing and stop.\n",
		);
		const { harness, parent, child } = await setup();
		parent.push(
			agentCall({ description: "d", prompt: "p", subagent_type: "limited", run_in_background: false }),
			fauxAssistantMessage("done"),
		);
		child.push(fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" })]), fauxAssistantMessage("never reached"));
		await harness.session.prompt("go");
		expect(text(agentResult(harness))).toContain("Subagent did not complete (terminate mode: MAX_TURNS).");
	});

	it("does not give subagents the agent tool beyond the nesting limit", async () => {
		const { harness, parent, child, childRequests } = await setup({ settings: { agents: { maxSubagentDepth: 1 } } });
		parent.push(agentCall({ description: "d", prompt: "p", run_in_background: false }), fauxAssistantMessage("done"));
		child.push(fauxAssistantMessage("ok"));
		await harness.session.prompt("go");
		expect(getCurrentTools(childRequests[0].messages).map((tool) => tool.name)).not.toContain("agent");
	});

	it("lets nested agents run in the foreground below the limit", async () => {
		const { harness, parent, child, childRequests } = await setup();
		parent.push(
			agentCall({ description: "outer", prompt: "delegate", run_in_background: false }),
			fauxAssistantMessage("done"),
		);
		child.push(
			fauxAssistantMessage([fauxToolCall("agent", { description: "inner", prompt: "inner task" })]),
			fauxAssistantMessage("inner answer"),
			fauxAssistantMessage("outer answer"),
		);
		await harness.session.prompt("go");
		expect(getCurrentTools(childRequests[0].messages).map((tool) => tool.name)).toContain("agent");
		expect(text(agentResult(harness))).toBe("outer answer");
	});

	it("applies the subagent's approval mode and denies dialogs in the background", async () => {
		const plan = await setup({ settings: { approvalMode: "plan" }, approval: true });
		plan.parent.push(
			agentCall({ description: "d", prompt: "p", run_in_background: false }),
			fauxAssistantMessage("done"),
		);
		plan.child.push(
			fauxAssistantMessage([fauxToolCall("edit", { path: "a.ts" })]),
			fauxAssistantMessage("could not edit"),
		);
		await plan.harness.session.prompt("go");
		expect(plan.ran).toEqual([]);
		expect(JSON.stringify(plan.childRequests[1].messages)).toContain("Tool blocked by plan mode");

		// An untrusted project keeps the parent's default mode, so the bash call would need a dialog.
		const asking = await setup({ settings: { approvalMode: "default" }, approval: true });
		asking.harness.settingsManager.setProjectTrusted(false);
		asking.parent.push(
			agentCall({ description: "d", prompt: "p" }),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("noted"),
		);
		asking.child.push(
			fauxAssistantMessage([fauxToolCall("bash", { command: "npm test" })]),
			fauxAssistantMessage("blocked"),
		);
		await asking.harness.session.prompt("go");
		await vi.waitFor(() => expect(JSON.stringify(asking.harness.session.messages.at(-1))).toContain("noted"));
		expect(JSON.stringify(asking.childRequests[1].messages)).toContain(
			"agents running in the background cannot ask the user",
		);
		expect(asking.ran).toEqual([]);
	});

	it("reports unknown task ids to task_stop", async () => {
		const { harness, parent } = await setup();
		parent.push(fauxAssistantMessage([fauxToolCall("task_stop", { task_id: "nope" })]), fauxAssistantMessage("done"));
		await harness.session.prompt("go");
		const result = harness.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "task_stop",
		);
		expect(text(result)).toContain('No background task found with ID "nope".');
	});
});
