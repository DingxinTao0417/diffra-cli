/**
 * The Goal tools: `get_goal` reads the Goal record, `update_goal` records a proposal that the Goal is
 * complete or blocked. Neither changes the Goal: only the verifier's acceptance does.
 */

import { Type } from "typebox";
import { StringEnum } from "../../core/extensions/diffra-ai-extension-view.ts";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { activeTime, type Goal } from "./state.ts";
import type { GoalProposal } from "./verifier.ts";

export const GET_GOAL_TOOL_NAME = "get_goal";
export const UPDATE_GOAL_TOOL_NAME = "update_goal";

/** Same-host access to the Goal runtime's state. */
export interface GoalToolHost {
	/** The current Goal, whatever its status. */
	goal(): Goal | undefined;
	/** Whether a Goal turn is running, so a proposal can be recorded for it. */
	inGoalTurn(): boolean;
	/** Record a proposal for the running turn: whether it goes to the verifier, or why it was refused. */
	recordProposal(proposal: GoalProposal): ProposalRecording;
}

/** The outcome of recording a proposal. `streak` counts turns of the same repeated blocker. */
export type ProposalRecording =
	| { kind: "recorded"; ready: boolean; streak: number }
	| { kind: "refused"; error: string };

const MAX_REASON_CHARS = 8_000;
const MAX_REASON_BYTES = 16_000;

const getGoalSchema = Type.Object({});

/** `get_goal`: the objective, status, budget figures, and verifier feedback, as JSON. */
export function createGetGoalToolDefinition(host: GoalToolHost): ToolDefinition<typeof getGoalSchema> {
	return {
		name: GET_GOAL_TOOL_NAME,
		label: "GetGoal",
		description:
			"Read the active Goal: its objective, status, token, turn, and time budgets, and the verifier's feedback on the last proposal. Read-only.",
		parameters: getGoalSchema,
		defaultActive: false,
		async execute() {
			const goal = host.goal();
			const record =
				goal?.status === "active"
					? {
							active: true,
							goalId: goal.goalId,
							revision: goal.revision,
							objective: goal.objective,
							status: goal.status,
							tokensUsed: goal.tokensUsed,
							...(goal.tokenBudget === undefined
								? {}
								: {
										tokenBudget: goal.tokenBudget,
										tokensRemaining: Math.max(0, goal.tokenBudget - goal.tokensUsed),
									}),
							turnsFinished: goal.turnCount,
							...(goal.turnBudget === undefined ? {} : { turnBudget: goal.turnBudget }),
							activeMinutes: Math.floor(activeTime(goal) / 60_000),
							...(goal.activeTimeBudgetMs === undefined
								? {}
								: { activeMinutesBudget: Math.round(goal.activeTimeBudgetMs / 60_000) }),
							...(goal.windDown ? { finalTurn: true } : {}),
							...(goal.verifierFeedback ? { verifierFeedback: goal.verifierFeedback } : {}),
						}
					: {
							active: false,
							lastGoal: goal
								? {
										objective: goal.objective,
										status: goal.status,
										...(goal.lastReason ? { reason: goal.lastReason } : {}),
									}
								: null,
						};
			return { content: [{ type: "text", text: JSON.stringify(record, null, 2) }], details: undefined };
		},
	};
}

const updateGoalSchema = Type.Object({
	status: StringEnum(["complete", "blocked"] as const, {
		description:
			"complete: every requirement of the objective is met. blocked: the Goal cannot go on without the user or an outside change.",
	}),
	reason: Type.String({
		description:
			"Why the Goal is complete or blocked, citing the tool results that prove it. For blocked: the cause and what would unblock it.",
	}),
	blockerKind: Type.Optional(
		StringEnum(["authority", "external", "repeated", "infeasible"] as const, {
			description:
				"For blocked. authority: needs the user's permission or a material choice. external: needs a change outside the workspace. infeasible: the objective cannot be met as written. repeated (default): the same technical blocker on three consecutive Goal turns.",
		}),
	),
});

const UPDATE_GOAL_DESCRIPTION = `Propose that the active Goal is complete or blocked. This only records a proposal: after this turn ends, an independent verifier judges it against the evidence of the Goal's turns, and only its acceptance ends the Goal. A rejected proposal comes back as verifier feedback in the next turn.

Call it only when the evidence is in this conversation: run the decisive checks yourself right before the call. At most one proposal per turn. A repeated blocker goes to the verifier only after the same blocker with the same reason is reported on three consecutive Goal turns; authority, external, and infeasible blockers go at once.

When the result says the proposal is ready for verification, end your turn without any text. Never tell the user that the Goal is complete or blocked.`;

/** `update_goal`: record a completion or blocker proposal; a ready one ends the turn. */
export function createUpdateGoalToolDefinition(host: GoalToolHost): ToolDefinition<typeof updateGoalSchema> {
	return {
		name: UPDATE_GOAL_TOOL_NAME,
		label: "UpdateGoal",
		description: UPDATE_GOAL_DESCRIPTION,
		parameters: updateGoalSchema,
		defaultActive: false,
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			if (!host.inGoalTurn() || host.goal()?.status !== "active") {
				throw new Error("update_goal works only during a turn of an active Goal.");
			}
			const reason = params.reason.trim();
			if (reason === "") throw new Error("reason must not be empty.");
			if (reason.length > MAX_REASON_CHARS || Buffer.byteLength(reason) > MAX_REASON_BYTES) {
				throw new Error(`reason must be at most ${MAX_REASON_CHARS} characters and ${MAX_REASON_BYTES} bytes.`);
			}
			const proposal: GoalProposal =
				params.status === "blocked"
					? { status: "blocked", reason, blockerKind: params.blockerKind ?? "repeated" }
					: { status: "complete", reason };
			const recorded = host.recordProposal(proposal);
			if (recorded.kind === "refused") throw new Error(recorded.error);
			const nextAction = recorded.ready
				? "End this turn now, without any text. The verifier judges the proposal after the turn ends. Never tell the user that the Goal is complete or blocked."
				: `A repeated blocker goes to the verifier after it is reported with the same reason on 3 consecutive Goal turns; this is turn ${recorded.streak} of 3. Keep working on the objective, or use another blockerKind if one applies.`;
			const result = {
				proposalRecorded: true,
				readyForVerification: recorded.ready,
				goalLifecycleChanged: false,
				nextAction,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
				details: undefined,
				...(recorded.ready ? { terminate: true } : {}),
			};
		},
	};
}
