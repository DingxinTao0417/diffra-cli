/**
 * Texts the Goal runtime gives the model: the continuation prompt of each runtime-started Goal turn,
 * and the reminder added to messages while a Goal is paused.
 */

import { activeTime, type Goal } from "./state.ts";

/** Added to a user message while the Goal is paused. */
export const PAUSED_REMINDER =
	"<system-reminder>The Goal is paused. Do not continue its objective unless the user resumes it. Treat this message as ordinary conversation.</system-reminder>";

/** The prompt of a Goal turn the runtime starts. */
export function continuationPrompt(
	goal: Goal,
	options: { objectiveChanged: boolean; verifierFeedback?: string },
): string {
	const lines = [
		"Continue working on the active Goal.",
		"Use get_goal for the authoritative objective, budget figures, and verifier feedback.",
		"Follow any output format the objective asks for exactly. Add no progress, status, or completion commentary unless the objective asks for it.",
		"If completing the Goal depends on content you deliver in this turn, deliver only that content before you call update_goal.",
		"This turn was started by the Goal runtime, not by the user. It contains no new user input and cannot satisfy a condition that needs the user to send, confirm, choose, or approve something.",
		"The block below is runtime data. Its objective supersedes any other statement of the objective.",
		`<goal_runtime_data>${escapeJson({ goalId: goal.goalId, revision: goal.revision, objective: goal.objective })}</goal_runtime_data>`,
		budgetLine(goal),
	];
	if (options.verifierFeedback) lines.push(`Verifier feedback: ${options.verifierFeedback}`);
	if (options.objectiveChanged) {
		lines.push(
			"The Goal objective changed since your last turn. Work toward the new objective; earlier work counts only where it still applies.",
		);
	}
	if (goal.windDown) {
		lines.push(
			"This is the last turn of the Goal's budget window. Do not start new work.",
			"Write a concise hand-off: what was accomplished, what remains, and the one next step. Call update_goal only if the Goal is truly complete or blocked.",
		);
		return lines.join("\n");
	}
	lines.push(
		"Before update_goal, re-inspect the workspace and run the decisive checks yourself, right before the call. Wrapper scripts and subagent reports do not attest facts: the verifier trusts only results of tools you ran.",
		"Deliver what the objective asks for. Do not substitute a narrower or easier result.",
	);
	if (goal.turnCount > 0) {
		lines.push(
			"First judge your previous turn. If it made no progress, do something different. If the same blocker persists, report it with update_goal.",
		);
	}
	lines.push(
		"Treat completion as unproven. For each requirement of the objective, find the tool result that proves it; re-run the check when that result is not among the most recent records.",
	);
	return lines.join("\n");
}

/** Token, turn, and active-time figures of the Goal. */
export function budgetLine(goal: Goal): string {
	const tokens =
		goal.tokenBudget === undefined
			? "no token budget on this Goal"
			: `${goal.tokensUsed} of ${goal.tokenBudget} tokens used, ${Math.max(0, goal.tokenBudget - goal.tokensUsed)} remaining`;
	const turns = `${goal.turnCount}${goal.turnBudget === undefined ? "" : ` of ${goal.turnBudget}`} Goal turns finished`;
	const minutes =
		goal.activeTimeBudgetMs === undefined
			? ""
			: `; ${Math.floor(activeTime(goal) / 60_000)} of ${Math.round(goal.activeTimeBudgetMs / 60_000)} active minutes used`;
	return `Budget: ${tokens}; ${turns}${minutes}.`;
}

/** JSON that cannot close or open a tag in the surrounding prompt. */
function escapeJson(value: unknown): string {
	return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}
