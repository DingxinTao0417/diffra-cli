import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type TranscriptContext,
} from "@diffra-ai/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createMemoryExtension } from "../../src/extensions/memory/index.ts";
import { memoryRoots } from "../../src/extensions/memory/store.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

type Step = AssistantMessage | ((context: TranscriptContext) => AssistantMessage);

describe("auto memory", () => {
	const harnesses: Harness[] = [];
	let base: string;
	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "diffra-memory-suite-"));
		vi.stubEnv("DIFFRA_MEMORY_BASE_DIR", base);
	});
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllEnvs();
		rmSync(base, { recursive: true, force: true });
	});

	async function setup(settings: Partial<Settings> = {}) {
		const main: Step[] = [];
		const extractor: Step[] = [];
		const selector: Step[] = [];
		const forget: Step[] = [];
		const mainRequests: TranscriptContext[] = [];
		const harness = await createHarness({ settings, extensionFactories: [createMemoryExtension()] });
		harnesses.push(harness);
		const notices: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
		});
		const dispatch = (context: TranscriptContext) => {
			const prompt = getCurrentSystemPrompt(context.messages);
			const queue = prompt.includes("You maintain the auto memory")
				? extractor
				: prompt.startsWith("Select memories")
					? selector
					: prompt.startsWith("Pick the memories")
						? forget
						: main;
			if (queue === main) mainRequests.push(context);
			const step =
				queue.shift() ?? fauxAssistantMessage(queue === selector ? '{"selected_memories": []}' : "(no step)");
			return typeof step === "function" ? step(context) : step;
		};
		harness.setResponses(Array.from({ length: 30 }, () => dispatch));
		return { harness, main, extractor, selector, forget, mainRequests, notices, roots: memoryRoots(harness.tempDir) };
	}

	const writeMemory = (dir: string, file: string, name: string, keywords: string[]) => {
		mkdirSync(join(dir, "feedback"), { recursive: true });
		writeFileSync(
			join(dir, "feedback", file),
			`---\nname: ${name}\ndescription: ${name}\ntype: feedback\nkeywords: ${JSON.stringify(keywords)}\n---\nAlways use pnpm in this project.\n`,
		);
	};

	it("puts the memory policy and catalog in the system prompt and recalls matching memories", async () => {
		const { harness, main, mainRequests, roots } = await setup({ memory: { enableManagedAutoMemory: false } });
		writeMemory(roots.project, "pnpm.md", "Package manager preference", ["pnpm"]);
		main.push(fauxAssistantMessage("ok"));
		await harness.session.prompt("which package manager, pnpm or npm?");
		const prompt = getCurrentSystemPrompt(mainRequests[0].messages);
		expect(prompt).toContain("# auto memory");
		expect(prompt).toContain(`PROJECT memory (this project only): ${roots.project}`);
		expect(prompt).toContain("Your MEMORY.md is currently empty.");
		const request = JSON.stringify(mainRequests[0].messages);
		expect(request).toContain("## Relevant memory");
		expect(request).toContain("Always use pnpm in this project.");
	});

	it("extracts memories in the background after a turn and rebuilds the index", async () => {
		const { harness, main, extractor, roots } = await setup();
		const file = join(roots.user, "feedback", "terse.md");
		main.push(fauxAssistantMessage("noted"));
		extractor.push(
			fauxAssistantMessage([
				fauxToolCall("write", {
					path: file,
					content:
						"---\nname: Terse answers\ndescription: The user wants short answers\ntype: feedback\n---\nKeep answers short.\n",
				}),
			]),
			fauxAssistantMessage("saved"),
		);
		await harness.session.prompt("please keep your answers short from now on");
		await vi.waitFor(() =>
			expect(readFileSync(join(roots.user, "MEMORY.md"), "utf-8")).toContain("[Terse answers](feedback/terse.md)"),
		);
		const meta = JSON.parse(readFileSync(join(roots.project, "..", "meta.json"), "utf-8"));
		expect(meta.extractedThrough.sessionId).toBe(harness.sessionManager.getSessionId());
	});

	it("keeps the extractor inside the memory directories", async () => {
		const { harness, main, extractor } = await setup();
		const outside = join(harness.tempDir, "outside.txt");
		main.push(fauxAssistantMessage("ok"));
		let toolResult = "";
		extractor.push(fauxAssistantMessage([fauxToolCall("write", { path: outside, content: "x" })]), (context) => {
			toolResult = JSON.stringify(context.messages.at(-1));
			return fauxAssistantMessage("done");
		});
		await harness.session.prompt("remember nothing");
		await vi.waitFor(() => expect(toolResult).toContain("Only the memory directories can be used"));
		expect(existsSync(outside)).toBe(false);
	});

	it("forgets memories a model picks", async () => {
		const { harness, forget, roots, notices } = await setup({ memory: { enableManagedAutoMemory: false } });
		writeMemory(roots.project, "pnpm.md", "Package manager preference", ["pnpm"]);
		const path = join(roots.project, "feedback", "pnpm.md");
		forget.push(fauxAssistantMessage(JSON.stringify({ forget: [path] })));
		await harness.session.prompt("/forget the pnpm preference");
		expect(existsSync(path)).toBe(false);
		expect(notices.at(-1)).toContain("Forgot 1 memory:");
	});

	it("stops background work when the session ends instead of using a stale context", async () => {
		const { harness, main, extractor } = await setup();
		main.push(fauxAssistantMessage("ok"));
		extractor.push(fauxAssistantMessage("should not run"));
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			await harness.session.prompt("remember that I like tabs");
			// As the CLI does when a print-mode run ends: shutdown event, then dispose.
			await emitSessionShutdownEvent(harness.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			harnesses.splice(harnesses.indexOf(harness), 1);
			harness.cleanup();
			await new Promise((resolve) => setTimeout(resolve, 50));
		} finally {
			process.off("unhandledRejection", onRejection);
		}
		expect(rejections).toEqual([]);
		expect(extractor).toHaveLength(1);
	});

	it("does not extract when auto memory is off", async () => {
		const { harness, main, extractor, roots } = await setup({ memory: { enableManagedAutoMemory: false } });
		main.push(fauxAssistantMessage("ok"));
		extractor.push(fauxAssistantMessage("should not run"));
		await harness.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(extractor).toHaveLength(1);
		expect(existsSync(join(roots.project, "..", "meta.json"))).toBe(true);
	});
});
