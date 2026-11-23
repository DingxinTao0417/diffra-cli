import { fauxAssistantMessage, fauxToolCall } from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { QuestionsRequest } from "../../src/core/decisions.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createApprovalExtension } from "../../src/extensions/approval/index.ts";
import { createQuestionsExtension } from "../../src/extensions/questions/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const QUESTIONS = [
	{
		question: "Which database should the cache use?",
		header: "Database",
		options: [
			{ label: "SQLite", description: "A file next to the app" },
			{ label: "Redis", description: "A separate server" },
		],
		multiSelect: false,
		recommended: 0,
	},
	{
		question: "Which platforms should it support?",
		header: "Platforms",
		options: [{ label: "Windows" }, { label: "macOS" }, { label: "Linux" }],
		multiSelect: true,
		recommended: 7,
	},
];

describe("ask_user_question", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(options: { ui?: Partial<ExtensionUIContext>; settings?: Partial<Settings>; noUi?: boolean }) {
		const harness = await createHarness({
			settings: options.settings,
			extensionFactories: [createApprovalExtension(), createQuestionsExtension()],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions(
			options.noUi ? { mode: "print" } : { uiContext: createTestUiContext(options.ui) },
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("ask_user_question", { questions: QUESTIONS })]),
			fauxAssistantMessage("done"),
		]);
		return harness;
	}

	function result(harness: Harness): ToolResultMessage {
		const message = harness.session.messages.find((entry): entry is ToolResultMessage => entry.role === "toolResult");
		if (!message) throw new Error("no tool result");
		return message;
	}

	const text = (message: ToolResultMessage) =>
		message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

	it("asks hosts that render questions and returns the answers as the tool result", async () => {
		const requests: QuestionsRequest[] = [];
		const harness = await setup({
			settings: { approvalMode: "plan" },
			ui: {
				askQuestions: async (request) => {
					requests.push(request);
					return [
						{ kind: "text", text: "Postgres" },
						{ kind: "options", labels: ["Windows", "macOS"] },
					];
				},
			},
		});
		await harness.session.prompt("build the cache");
		expect(requests[0].questions).toEqual([
			{
				question: "Which database should the cache use?",
				header: "Database",
				options: [
					{ label: "SQLite", description: "A file next to the app" },
					{ label: "Redis", description: "A separate server" },
				],
				multiSelect: false,
				recommended: 0,
			},
			{
				question: "Which platforms should it support?",
				header: "Platforms",
				options: [
					{ label: "Windows", description: undefined },
					{ label: "macOS", description: undefined },
					{ label: "Linux", description: undefined },
				],
				multiSelect: true,
				recommended: undefined,
			},
		]);
		const message = result(harness);
		expect(message.isError).toBe(false);
		expect(text(message)).toBe(
			"The user answered:\n1. Which database should the cache use?\n   Postgres\n2. Which platforms should it support?\n   Windows, macOS",
		);
		expect(message.details).toMatchObject({ answered: true });
	});

	it("falls back to select and input where the host renders no questions", async () => {
		const shown: string[][] = [];
		const choices = ["Type an answer", "No preference"];
		const harness = await setup({
			settings: { approvalMode: "default" },
			ui: {
				select: async (_title, options) => {
					shown.push(options);
					return choices.shift();
				},
				input: async () => "Postgres",
			},
		});
		await harness.session.prompt("build the cache");
		expect(shown[0]).toEqual([
			"SQLite (recommended): A file next to the app",
			"Redis: A separate server",
			"Type an answer",
			"No preference",
		]);
		expect(text(result(harness))).toContain("   Postgres\n2. Which platforms should it support?\n   No preference");
	});

	it("reports dismissed questions and refuses to ask without a UI", async () => {
		const dismissed = await setup({ ui: { askQuestions: async () => undefined } });
		await dismissed.session.prompt("go");
		expect(text(result(dismissed))).toBe("The user dismissed the questions without answering.");

		const headless = await setup({ noUi: true });
		await headless.session.prompt("go");
		expect(result(headless).isError).toBe(true);
		expect(text(result(headless))).toContain("No user is available to answer questions.");
	});
});
