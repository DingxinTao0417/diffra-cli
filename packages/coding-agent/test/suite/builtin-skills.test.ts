import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentSystemPrompt, type TranscriptContext } from "@diffra-ai/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createBuiltinSkillsExtension } from "../../src/extensions/skills/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

describe("built-in skills", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** A session with the real resource loader, so extension-provided skills load as in the CLI. */
	async function setup() {
		const base = mkdtempSync(join(tmpdir(), "diffra-builtin-skills-"));
		directories.push(base);
		mkdirSync(join(base, "agent"));
		mkdirSync(join(base, "project"));
		// The user's own ~/.agents/skills would load too, and may hold a skill of the same name.
		vi.stubEnv("HOME", base);
		const resourceLoader = new DefaultResourceLoader({
			cwd: join(base, "project"),
			agentDir: join(base, "agent"),
			extensionFactories: [{ name: "skills", factory: createBuiltinSkillsExtension(), builtin: true }],
		});
		await resourceLoader.reload();
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		const notices: Array<{ message: string; type?: string }> = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message, type) => notices.push({ message, type }) }),
		});
		const requests: TranscriptContext[] = [];
		harness.setResponses(
			Array.from({ length: 5 }, () => (context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage("ok");
			}),
		);
		return { harness, notices, requests };
	}

	const lastUserText = (context: TranscriptContext) => JSON.stringify(context.messages.at(-1));

	it("offers the model-invoked bundled skills to the model, and not grill-me or handoff", async () => {
		const t = await setup();
		await t.harness.session.prompt("hello");
		const prompt = getCurrentSystemPrompt(t.requests[0].messages);
		for (const name of ["review", "batch", "find-skills", "mcp-builder", "ui-ux-pro-max"]) {
			expect(prompt).toContain(`<name>${name}</name>`);
		}
		expect(prompt).not.toContain("<name>grill-me</name>");
		expect(prompt).not.toContain("<name>handoff</name>");
	});

	it("/review and /batch run their skill with the arguments", async () => {
		const t = await setup();
		await t.harness.session.prompt("/review 123 --effort low");
		await vi.waitFor(() => expect(t.requests).toHaveLength(1));
		await t.harness.session.waitForIdle();
		expect(lastUserText(t.requests[0])).toContain("# Review code changes");
		expect(lastUserText(t.requests[0])).toContain("123 --effort low");
		await t.harness.session.prompt("/batch add a header src/**/*.ts");
		await vi.waitFor(() => expect(t.requests).toHaveLength(2));
		expect(lastUserText(t.requests[1])).toContain("# Apply an operation to many files");
		expect(lastUserText(t.requests[1])).toContain("add a header src/**/*.ts");
	});

	it("/grill-me and /handoff run their skill with the arguments", async () => {
		const t = await setup();
		await t.harness.session.prompt("/grill-me the caching plan");
		await vi.waitFor(() => expect(t.requests).toHaveLength(1));
		await t.harness.session.waitForIdle();
		expect(lastUserText(t.requests[0])).toContain("# Grill me");
		expect(lastUserText(t.requests[0])).toContain("the caching plan");
		await t.harness.session.prompt("/handoff finish the migration");
		await vi.waitFor(() => expect(t.requests).toHaveLength(2));
		expect(lastUserText(t.requests[1])).toContain("# Handoff");
		expect(lastUserText(t.requests[1])).toContain("finish the migration");
	});

	it("loads every bundled skill without diagnostics", async () => {
		const t = await setup();
		const { skills, diagnostics } = t.harness.session.resourceLoader.getSkills();
		expect(diagnostics).toEqual([]);
		expect(skills.map((skill) => skill.name).sort()).toEqual([
			"batch",
			"find-skills",
			"grill-me",
			"handoff",
			"mcp-builder",
			"review",
			"ui-ux-pro-max",
		]);
	});

	it("/learn asks for a project skill from the source, treated as data", async () => {
		const t = await setup();
		await t.harness.session.prompt("/learn");
		expect(t.notices.at(-1)?.type).toBe("error");
		expect(t.notices.at(-1)?.message).toMatch(/^Usage: \/learn <path\|URL\|text> \[focus\]/);
		mkdirSync(join(t.harness.tempDir, ".diffra", "skills", "learned-skill-deploy"), { recursive: true });
		await t.harness.session.prompt("/learn docs/deploy.md only rollback");
		await vi.waitFor(() => expect(t.requests).toHaveLength(1));
		const request = lastUserText(t.requests[0]);
		expect(request).toContain("<user_data>\\ndocs/deploy.md only rollback\\n</user_data>");
		expect(request).toContain("do not reuse their names): learned-skill-deploy.");
		expect(request).toContain(".diffra/skills/learned-skill-<name>/SKILL.md");
		expect(request).toContain("source: learned");
	});
});
