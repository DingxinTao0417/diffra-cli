import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@diffra-ai/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionManager } from "../../src/core/session-manager.ts";
import { writeSessionMarker } from "../../src/extensions/worktree/git-worktree.ts";
import { createWorktreeExtension, readWorktree } from "../../src/extensions/worktree/index.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

type Step = AssistantMessage | ((context: TranscriptContext) => AssistantMessage);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		encoding: "utf-8",
	}).trim();

describe("worktree tools", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => initTheme("dark"));
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(sessionManager?: SessionManager, repository?: string) {
		const steps: Step[] = [];
		const requests: TranscriptContext[] = [];
		const harness = await createHarness({ sessionManager, extensionFactories: [createWorktreeExtension()] });
		harnesses.push(harness);
		const cwd = repository ?? harness.tempDir;
		if (!repository) {
			git(cwd, "init", "-q", "-b", "main");
			writeFileSync(join(cwd, "a.txt"), "a\n");
			git(cwd, "add", "a.txt");
			git(cwd, "commit", "-q", "-m", "init");
		}
		const statuses = new Map<string, string | undefined>();
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ setStatus: (key, text) => statuses.set(key, text) }),
		});
		harness.setResponses(
			Array.from({ length: 20 }, () => (context: TranscriptContext) => {
				requests.push(context);
				const step = steps.shift() ?? fauxAssistantMessage("ok");
				return typeof step === "function" ? step(context) : step;
			}),
		);
		return { harness, steps, requests, statuses, cwd };
	}

	const toolResult = (context: TranscriptContext) => JSON.stringify(context.messages.at(-1));

	it("enters a worktree, refuses a second one, and records it for the footer", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([fauxToolCall("enter_worktree", { name: "feature" })]),
			fauxAssistantMessage([fauxToolCall("enter_worktree", {})]),
			fauxAssistantMessage("done"),
		);
		await t.harness.session.prompt("work in a worktree");
		// git reports the real path; the temp directory may be reached through a junction.
		const path = join(realpathSync.native(t.harness.tempDir), ".diffra", "worktrees", "feature");
		const entered = JSON.parse((t.requests[1].messages.at(-1)?.content as Array<{ text: string }>)[0].text) as {
			message: string;
		};
		expect(entered.message).toBe(
			`Created worktree "feature" at ${path} on branch worktree-feature. Use this absolute path for all subsequent file operations until you call exit_worktree.`,
		);
		expect(toolResult(t.requests[1])).toContain("worktree-feature");
		expect(toolResult(t.requests[2])).toContain("Already inside a git worktree. Call exit_worktree first");
		expect(existsSync(path)).toBe(true);
		expect(readWorktree(t.harness.sessionManager.getBranch())).toMatchObject({ slug: "feature" });
		expect(t.statuses.get("worktree")).toContain("⎇ worktree-feature (feature)");
	});

	it("refuses to remove a worktree with changes unless told to discard them", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([fauxToolCall("enter_worktree", { name: "dirty" })]),
			(context) => {
				const { worktreePath } = JSON.parse(
					(context.messages.at(-1)?.content as Array<{ text: string }>)[0].text,
				) as { worktreePath: string };
				writeFileSync(join(worktreePath, "scratch.txt"), "x\n");
				return fauxAssistantMessage([fauxToolCall("exit_worktree", { name: "dirty", action: "remove" })]);
			},
			fauxAssistantMessage([
				fauxToolCall("exit_worktree", { name: "dirty", action: "remove", discard_changes: true }),
			]),
			fauxAssistantMessage("done"),
		);
		await t.harness.session.prompt("try a worktree");
		expect(toolResult(t.requests[2])).toContain(
			'Refusing to remove worktree \\"dirty\\" — it has 0 tracked change(s) and 1 untracked file(s).',
		);
		expect(toolResult(t.requests[3])).toContain("and deleted branch worktree-dirty");
		expect(existsSync(join(t.harness.tempDir, ".diffra", "worktrees", "dirty"))).toBe(false);
		expect(git(t.harness.tempDir, "branch", "--list", "worktree-dirty")).toBe("");
		expect(readWorktree(t.harness.sessionManager.getBranch())).toBeNull();
		expect(t.statuses.get("worktree")).toBeUndefined();
	});

	it("keeps a worktree, and refuses to remove another session's or a missing one", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([fauxToolCall("enter_worktree", { name: "mine" })]),
			fauxAssistantMessage([fauxToolCall("exit_worktree", { name: "mine", action: "keep" })]),
			() => {
				writeSessionMarker(join(t.harness.tempDir, ".diffra", "worktrees", "mine"), "other-session");
				return fauxAssistantMessage([fauxToolCall("exit_worktree", { name: "mine", action: "remove" })]);
			},
			fauxAssistantMessage([fauxToolCall("exit_worktree", { name: "gone", action: "keep" })]),
			fauxAssistantMessage("done"),
		);
		await t.harness.session.prompt("worktree");
		expect(toolResult(t.requests[2])).toContain('Kept worktree \\"mine\\"');
		expect(toolResult(t.requests[3])).toContain('Worktree \\"mine\\" belongs to another session (other-session).');
		expect(toolResult(t.requests[4])).toContain('Worktree \\"gone\\" not found at');
		expect(existsSync(join(t.harness.tempDir, ".diffra", "worktrees", "mine"))).toBe(true);
	});

	it("reminds a resumed session of its active worktree", async () => {
		const first = await setup();
		first.steps.push(
			fauxAssistantMessage([fauxToolCall("enter_worktree", { name: "resume-me" })]),
			fauxAssistantMessage("ok"),
		);
		await first.harness.session.prompt("start");
		const later = await setup(first.harness.sessionManager, first.cwd);
		later.steps.push(fauxAssistantMessage("continuing"));
		await later.harness.session.prompt("continue");
		expect(JSON.stringify(later.requests[0].messages)).toContain('[Resumed] Active worktree: \\"resume-me\\"');
	});

	it("refuses outside a git repository", async () => {
		const harness = await createHarness({ extensionFactories: [createWorktreeExtension()] });
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		const requests: TranscriptContext[] = [];
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("enter_worktree", {})]),
			(context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt("worktree");
		expect(toolResult(requests[0])).toContain("is not a git repository. Initialize the repo with `git init` first.");
	});
});
