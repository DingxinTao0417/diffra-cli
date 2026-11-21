import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { collectEvidence, GOAL_CONTINUATION_TYPE } from "../src/extensions/goals/evidence.ts";
import { parseGoalCommand } from "../src/extensions/goals/index.ts";
import { budgetLine, continuationPrompt } from "../src/extensions/goals/prompts.ts";
import {
	checkBudgets,
	createGoal,
	editGoal,
	GOAL_ENTRY,
	type Goal,
	goalCard,
	limitGoal,
	readGoal,
	resumeGoal,
	spentLimit,
} from "../src/extensions/goals/state.ts";

const base = { parentId: null, timestamp: new Date(0).toISOString() };

describe("/goal parsing", () => {
	it("reads keywords, set and edit, and treats other text as an objective", () => {
		expect(parseGoalCommand("")).toEqual({ kind: "status" });
		expect(parseGoalCommand("pause")).toEqual({ kind: "pause" });
		expect(parseGoalCommand("resume")).toEqual({ kind: "resume" });
		for (const word of ["clear", "stop", "off", "reset", "none", "cancel"]) {
			expect(parseGoalCommand(word)).toEqual({ kind: "clear" });
		}
		expect(parseGoalCommand("fix the build")).toEqual({ kind: "set", objective: "fix the build" });
		expect(parseGoalCommand("pause the world")).toEqual({ kind: "set", objective: "pause the world" });
		expect(parseGoalCommand("set ship it")).toEqual({ kind: "set", objective: "ship it" });
		expect(parseGoalCommand("edit ship it\nfast")).toEqual({ kind: "edit", objective: "ship it fast" });
		expect(parseGoalCommand("set")).toEqual({ kind: "invalid", message: "`/goal set` requires an objective." });
		expect(parseGoalCommand("edit  ")).toEqual({ kind: "invalid", message: "`/goal edit` requires an objective." });
	});
});

describe("goal budgets", () => {
	it("arms a 30,000,000 token budget by default and no turn or time budget", () => {
		const goal = createGoal("x", null, {});
		expect(goal).toMatchObject({ status: "active", revision: 1, tokenBudget: 30_000_000, turnCount: 0 });
		expect(goal.turnBudget).toBeUndefined();
		expect(goal.activeTimeBudgetMs).toBeUndefined();
		expect(createGoal("x", null, { tokenBudget: -1, maxTurns: 5, maxActiveMinutes: 30 })).toMatchObject({
			turnBudget: 5,
			activeTimeBudgetMs: 1_800_000,
		});
		expect(createGoal("x", null, { tokenBudget: -1 }).tokenBudget).toBeUndefined();
	});

	it("rejects budgets out of range", () => {
		expect(checkBudgets({ tokenBudget: 0 })).toEqual({
			kind: "invalid",
			message: "Invalid setting goals.tokenBudget: 0. Use -1 for none or an integer from 1 to 300000000.",
		});
		expect(checkBudgets({ maxTurns: 10_001 }).kind).toBe("invalid");
		expect(checkBudgets({ maxActiveMinutes: 1.5 }).kind).toBe("invalid");
		expect(checkBudgets({ tokenBudget: -1, maxTurns: 10_000, maxActiveMinutes: 10_080 }).kind).toBe("valid");
	});

	it("checks tokens, then turns, then time, and stops with the budget's reason", () => {
		const goal: Goal = { ...createGoal("x", null, { tokenBudget: 100, maxTurns: 2 }), tokensUsed: 150, turnCount: 2 };
		expect(spentLimit(goal)).toBe("token_budget");
		expect(spentLimit({ ...goal, tokensUsed: 10 })).toBe("turn_budget");
		const limited = limitGoal(goal, "token_budget");
		expect(limited).toMatchObject({ status: "usage_limited", limitKind: "token_budget" });
		expect(limited.lastReason).toBe(
			"The Goal spent its autonomous token budget (100 tokens). Resume the Goal to authorize another budget window, or clear it.",
		);
		expect(limitGoal({ ...goal, tokensUsed: 0 }, "turn_budget").lastReason).toBe(
			"The Goal ran its Goal-turn budget (2 turns). Resume the Goal to authorize another window of turns, or clear it.",
		);
	});

	it("resume moves only the spent ceiling ahead of its meter and keeps the meters", () => {
		const limited = limitGoal(
			{ ...createGoal("x", null, { tokenBudget: 100, maxTurns: 5 }), tokensUsed: 150, turnCount: 3 },
			"token_budget",
		);
		const resumed = resumeGoal(limited, { tokenBudget: 100, maxTurns: 5 });
		expect(resumed).toMatchObject({
			status: "active",
			tokensUsed: 150,
			tokenBudget: 250,
			turnBudget: 5,
			turnCount: 3,
		});
		expect(resumed.limitKind).toBeUndefined();
		expect(resumed.lastReason).toBeUndefined();
		expect(resumeGoal(limited, { tokenBudget: -1 }).tokenBudget).toBeUndefined();
	});

	it("edit bumps the revision and restarts the evidence window, but does not un-pause", () => {
		const paused: Goal = { ...createGoal("old", "a", {}), status: "paused", lastReason: "Paused with /goal pause." };
		const edited = editGoal(paused, "new", "b", {});
		expect(edited).toMatchObject({ objective: "new", revision: 2, evidenceAfter: "b", status: "paused" });
		expect(edited.lastReason).toBeUndefined();
	});
});

describe("goal state on the branch", () => {
	it("reads the newest goal-state entry; null after a clear", () => {
		const goal = createGoal("x", null, {});
		const entry = (id: string, data: unknown): SessionEntry => ({
			...base,
			id,
			type: "custom",
			customType: GOAL_ENTRY,
			data,
		});
		expect(readGoal([])).toBeUndefined();
		expect(readGoal([entry("1", { cause: "set", goal })])?.goalId).toBe(goal.goalId);
		expect(readGoal([entry("1", { cause: "set", goal }), entry("2", { cause: "clear", goal: null })])).toBeNull();
	});

	it("draws a card with meters, objective, and reason", () => {
		const goal: Goal = {
			...createGoal("ship it", null, { maxTurns: 20 }),
			status: "paused",
			turnCount: 3,
			tokensUsed: 1200,
			lastReason: "Paused with /goal pause.",
		};
		expect(goalCard(goal, false, 125_000)).toBe(
			"Goal paused\n3/20 turns · 2m · 1.2k/30.0m tokens\nGoal: ship it\nReason: Paused with /goal pause.",
		);
	});
});

describe("goal evidence", () => {
	const message = (id: string, msg: unknown): SessionEntry =>
		({ ...base, id, type: "message", message: msg }) as SessionEntry;

	it("collects the Goal's user input, replies, and tool results, labelled by what they can prove", () => {
		const branch: SessionEntry[] = [
			message("old", { role: "user", content: "before the goal", timestamp: 0 }),
			{
				...base,
				id: "c1",
				type: "custom_message",
				customType: GOAL_CONTINUATION_TYPE,
				content: "go",
				display: false,
			},
			message("a1", {
				role: "assistant",
				content: [
					{ type: "text", text: "Running tests" },
					{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
					{ type: "toolCall", id: "t2", name: "agent", arguments: { prompt: "check" } },
					{ type: "toolCall", id: "t3", name: "get_goal", arguments: {} },
				],
			}),
			message("r1", {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				content: [{ type: "text", text: "3 passed" }],
				isError: false,
			}),
			message("r2", {
				role: "toolResult",
				toolCallId: "t2",
				toolName: "agent",
				content: [{ type: "text", text: "all good" }],
				isError: false,
			}),
			message("r3", {
				role: "toolResult",
				toolCallId: "t3",
				toolName: "get_goal",
				content: [{ type: "text", text: "{}" }],
				isError: false,
			}),
			message("u2", { role: "user", content: "yes, I approve", timestamp: 0 }),
		];
		const records = collectEvidence(branch, "old");
		expect(records?.map((record) => [record.uuid, record.proofKind, record.turnId])).toEqual([
			["a1", "delivered_output", "turn-1"],
			["r1", "external_fact", "turn-1"],
			["r2", "execution_output", "turn-1"],
			["u2", "user_input", "turn-2"],
		]);
		expect(records?.[1].content).toBe('bash {"command":"npm test"}\n3 passed');
		expect(collectEvidence(branch, "missing")).toBeUndefined();
	});

	it("keeps the head and the end of a record over 8,000 bytes", () => {
		const text = `${"a".repeat(5000)}${"b".repeat(5000)}`;
		const records = collectEvidence([message("u", { role: "user", content: text, timestamp: 0 })], null);
		const content = records?.[0].content ?? "";
		expect(Buffer.byteLength(content)).toBeLessThanOrEqual(8_000);
		expect(content.startsWith("a".repeat(3000))).toBe(true);
		expect(content).toContain("bytes omitted");
		expect(content.endsWith("b".repeat(100))).toBe(true);
	});
});

describe("continuation prompt", () => {
	it("carries the objective as escaped runtime data, the budget, and the evidence rules", () => {
		const goal = { ...createGoal("make <b>it</b> & ship", null, { maxTurns: 10 }), tokensUsed: 1000, turnCount: 1 };
		const prompt = continuationPrompt(goal, { objectiveChanged: true, verifierFeedback: "tests not run" });
		expect(prompt).toContain("Continue working on the active Goal.");
		expect(prompt).toContain("\\u003cb\\u003eit\\u003c/b\\u003e \\u0026 ship");
		expect(prompt).not.toContain("<b>");
		expect(prompt).toContain(
			"Budget: 1000 of 30000000 tokens used, 29999000 remaining; 1 of 10 Goal turns finished.",
		);
		expect(prompt).toContain("Verifier feedback: tests not run");
		expect(prompt).toContain("The Goal objective changed since your last turn.");
		expect(prompt).toContain("First judge your previous turn.");
		expect(prompt).toContain("Treat completion as unproven.");
	});

	it("asks for a hand-off instead of new work on the wind-down turn", () => {
		const goal: Goal = { ...createGoal("x", null, {}), windDown: "token_budget" };
		const prompt = continuationPrompt(goal, { objectiveChanged: false });
		expect(prompt).toContain("This is the last turn of the Goal's budget window. Do not start new work.");
		expect(prompt).not.toContain("Treat completion as unproven.");
	});

	it("says when a Goal has no token budget", () => {
		expect(budgetLine(createGoal("x", null, { tokenBudget: -1 }))).toBe(
			"Budget: no token budget on this Goal; 0 Goal turns finished.",
		);
	});
});
