import type { AgentTool } from "@diffra-ai/agent-core";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@diffra-ai/ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionMode } from "../../src/core/extensions/types.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createGoalsExtension, type GoalEntryData } from "../../src/extensions/goals/index.ts";
import { createGoal, GOAL_ENTRY, readGoal } from "../../src/extensions/goals/state.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

type Step = AssistantMessage | ((context: TranscriptContext) => AssistantMessage);

const bash: AgentTool = {
	name: "bash",
	label: "bash",
	description: "bash",
	parameters: Type.Object({ command: Type.String() }),
	execute: async (_id, params) => ({
		content: [{ type: "text", text: `ran ${(params as { command: string }).command}: 3 passed` }],
		details: {},
	}),
};

const isVerifier = (context: TranscriptContext) =>
	getCurrentSystemPrompt(context.messages).startsWith("You are the independent verifier of a Goal");

describe("goals", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => initTheme("dark"));
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(
		options: { settings?: Partial<Settings>; mode?: ExtensionMode; sessionManager?: SessionManager } = {},
	) {
		const main: Step[] = [];
		const verifier: Step[] = [];
		const mainRequests: TranscriptContext[] = [];
		const verifierRequests: TranscriptContext[] = [];
		const harness = await createHarness({
			tools: [bash],
			settings: options.settings,
			sessionManager: options.sessionManager,
			extensionFactories: [createGoalsExtension()],
		});
		harnesses.push(harness);
		const notices: Array<{ message: string; type?: string }> = [];
		await harness.session.bindExtensions({
			mode: options.mode ?? "tui",
			uiContext: createTestUiContext({ notify: (message, type) => notices.push({ message, type }) }),
		});
		const dispatch = (context: TranscriptContext) => {
			const fromVerifier = isVerifier(context);
			(fromVerifier ? verifierRequests : mainRequests).push(context);
			const step = (fromVerifier ? verifier : main).shift() ?? fauxAssistantMessage("(no more steps)");
			return typeof step === "function" ? step(context) : step;
		};
		harness.setResponses(Array.from({ length: 40 }, () => dispatch));
		const goal = () => readGoal(harness.sessionManager.getBranch());
		const causes = () =>
			harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === GOAL_ENTRY ? [(entry.data as GoalEntryData).cause] : [],
				);
		return { harness, main, verifier, mainRequests, verifierRequests, notices, goal, causes };
	}

	const lastText = (context: TranscriptContext) => JSON.stringify(context.messages.at(-1));
	const complete = (reason = "npm test passed: 3 passed") =>
		fauxAssistantMessage([fauxToolCall("update_goal", { status: "complete", reason })]);
	const verdict = (decision: "accept" | "reject", reason: string) =>
		fauxAssistantMessage(JSON.stringify({ decision, reason }));

	describe("the Goal loop", () => {
		it("runs continuation turns until the verifier accepts a completion", async () => {
			const t = await setup();
			t.main.push(
				fauxAssistantMessage([fauxToolCall("bash", { command: "npm test" })]),
				fauxAssistantMessage("Tests ran."),
				complete(),
			);
			t.verifier.push(verdict("accept", "The bash result shows 3 passed."));
			await t.harness.session.prompt("/goal make the tests pass");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("complete"));

			expect(lastText(t.mainRequests[0])).toContain("Continue working on the active Goal.");
			expect(lastText(t.mainRequests[0])).toContain('\\"objective\\":\\"make the tests pass\\"');
			expect(getCurrentTools(t.mainRequests[0].messages).map((tool) => tool.name)).toEqual(
				expect.arrayContaining(["get_goal", "update_goal"]),
			);
			const request = JSON.parse(
				(t.verifierRequests[0].messages.at(-1)?.content as Array<{ text: string }>)[0].text,
			) as { proposal: unknown; evidence: Array<{ proofKind: string; content: string }>; omitted: number };
			expect(request.proposal).toEqual({ status: "complete", reason: "npm test passed: 3 passed" });
			expect(request.evidence.find((record) => record.proofKind === "external_fact")?.content).toContain(
				"ran npm test: 3 passed",
			);
			expect(request.omitted).toBe(0);
			expect(t.goal()).toMatchObject({ turnCount: 2, lastReason: "The bash result shows 3 passed." });
			expect(t.goal()?.tokensUsed).toBeGreaterThan(0);
			expect(t.causes()).toEqual(["set", "turn", "turn", "verifier_accept"]);
			expect(t.harness.session.getActiveToolNames()).not.toContain("update_goal");
		});

		it("feeds a rejection back to the next turn", async () => {
			const t = await setup();
			t.main.push(complete("done"), complete("npm test passed"));
			t.verifier.push(verdict("reject", "No test result is in the evidence."), verdict("accept", "ok"));
			await t.harness.session.prompt("/goal make the tests pass");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("complete"));
			expect(lastText(t.mainRequests[1])).toContain("Verifier feedback: No test result is in the evidence.");
			expect(t.causes()).toContain("verifier_reject");
		});

		it("sends a repeated blocker to the verifier on its third consecutive turn", async () => {
			const t = await setup();
			const blocked = () =>
				fauxAssistantMessage([fauxToolCall("update_goal", { status: "blocked", reason: "The registry is down." })]);
			t.main.push(blocked(), fauxAssistantMessage("waiting"), blocked(), fauxAssistantMessage("waiting"), blocked());
			t.verifier.push(verdict("accept", "Blocked by the registry outage."));
			await t.harness.session.prompt("/goal publish the package");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("blocked"));
			expect(t.verifierRequests).toHaveLength(1);
			expect(lastText(t.mainRequests[1])).toContain("this is turn 1 of 3");
			expect(t.goal()?.turnCount).toBe(3);
		});

		it("pauses after three idle continuation turns", async () => {
			const t = await setup();
			t.main.push(fauxAssistantMessage("hmm"), fauxAssistantMessage("hmm"), fauxAssistantMessage("hmm"));
			await t.harness.session.prompt("/goal do something vague");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("paused"));
			expect(t.goal()?.lastReason).toBe(
				"Three Goal turns in a row recorded nothing to judge and no proposal. Resume the Goal to try again, or edit its objective into one the model can act on and then resume it.",
			);
			expect(t.mainRequests).toHaveLength(3);
		});

		it("winds down with a hand-off turn, then stops, when the token budget is spent", async () => {
			const t = await setup({ settings: { goals: { tokenBudget: 1 } } });
			t.main.push(fauxAssistantMessage("did some work"), fauxAssistantMessage("Hand-off: done X, next Y."));
			await t.harness.session.prompt("/goal refactor everything");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("usage_limited"));
			expect(lastText(t.mainRequests[1])).toContain("This is the last turn of the Goal's budget window.");
			expect(t.goal()?.lastReason).toBe(
				"The Goal spent its autonomous token budget (1 tokens). Resume the Goal to authorize another budget window, or clear it.",
			);
			expect(t.mainRequests).toHaveLength(2);
		});

		it("pauses when the verifier cannot judge", async () => {
			const t = await setup();
			t.main.push(complete());
			t.verifier.push(fauxAssistantMessage("I think it is fine"));
			await t.harness.session.prompt("/goal ship it");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("paused"));
			expect(t.goal()?.lastReason).toBe(
				"The Goal verifier could not judge the proposal: the reply was not a valid decision. Run /goal resume to continue.",
			);
		});
	});

	describe("interrupts and commands", () => {
		it("pauses on an interrupted turn, reminds the model while paused, and resumes", async () => {
			const t = await setup();
			t.main.push(() => {
				void t.harness.session.abort();
				return fauxAssistantMessage("partial", { stopReason: "aborted" });
			});
			await t.harness.session.prompt("/goal ship it");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("paused"));
			expect(t.goal()?.lastReason).toBe("Interrupted by the user. Run /goal resume to continue.");

			t.main.push(fauxAssistantMessage("hi"));
			await t.harness.session.prompt("hello");
			expect(lastText(t.mainRequests[1])).toContain("The Goal is paused.");
			expect(t.goal()?.status).toBe("paused");

			t.main.push(complete());
			t.verifier.push(verdict("accept", "done"));
			await t.harness.session.prompt("/goal resume");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("complete"));
			await t.harness.session.prompt("/goal pause");
			expect(t.notices.at(-1)).toEqual({ message: "Only an active Goal can be paused.", type: "error" });
		});

		it("reports status and refuses commands that do not apply", async () => {
			const t = await setup();
			await t.harness.session.prompt("/goal");
			expect(t.notices.at(-1)?.message).toBe("No Goal set.");
			for (const [command, message] of [
				["/goal pause", "Cannot pause: no Goal is active."],
				["/goal resume", "Cannot resume: no Goal is active."],
				["/goal edit x", "Cannot edit: no Goal is active."],
				["/goal set", "`/goal set` requires an objective."],
			]) {
				await t.harness.session.prompt(command);
				expect(t.notices.at(-1)).toEqual({ message, type: "error" });
			}
			await t.harness.session.prompt("/goal clear");
			expect(t.causes()).toEqual([]);

			t.harness.settingsManager.setProjectTrusted(false);
			await t.harness.session.prompt("/goal ship it");
			expect(t.notices.at(-1)?.message).toBe(
				"/goal is only available in trusted workspaces. Trust this folder with /trust and try again.",
			);
		});

		it("refuses an invalid budget setting", async () => {
			const t = await setup({ settings: { goals: { maxTurns: 0 } } });
			await t.harness.session.prompt("/goal ship it");
			expect(t.notices.at(-1)?.message).toBe(
				"Invalid setting goals.maxTurns: 0. Use -1 for none or an integer from 1 to 10000.",
			);
			expect(t.goal()).toBeUndefined();
		});

		it("clears a Goal and restores a paused one in a later session", async () => {
			const t = await setup();
			t.main.push(() => {
				void t.harness.session.abort();
				return fauxAssistantMessage("partial", { stopReason: "aborted" });
			});
			await t.harness.session.prompt("/goal ship it");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("paused"));

			const later = await setup({ sessionManager: t.harness.sessionManager });
			await later.harness.session.prompt("/goal");
			expect(later.notices.at(-1)?.message).toContain("Goal paused");
			expect(later.notices.at(-1)?.message).toContain("Goal: ship it");
			await later.harness.session.prompt("/goal clear");
			expect(later.goal()).toBeNull();
		});
	});

	describe("headless runs", () => {
		it("in print mode, /goal returns once the Goal stops", async () => {
			const t = await setup({ mode: "print" });
			t.main.push(complete());
			t.verifier.push(verdict("accept", "done"));
			await t.harness.session.prompt("/goal ship it");
			expect(t.goal()?.status).toBe("complete");
		});

		it("in print mode, a user turn of a restored active Goal pauses it when the run ends", async () => {
			const first = await setup();
			first.harness.sessionManager.appendCustomEntry(GOAL_ENTRY, {
				cause: "set",
				goal: createGoal("ship it", null, {}),
			} satisfies GoalEntryData);
			const t = await setup({ mode: "print", sessionManager: first.harness.sessionManager });
			t.main.push(fauxAssistantMessage("ok"));
			await t.harness.session.prompt("hello");
			await vi.waitFor(() => expect(t.goal()?.status).toBe("paused"));
			expect(t.goal()?.lastReason).toBe(
				"The headless run finished before the Goal did. Resume the Goal in a later run.",
			);
			expect(t.goal()?.turnCount).toBe(1);
		});
	});
});
