/**
 * A goal: a session objective the agent keeps working on until an independent verifier accepts that
 * it is complete or blocked. Its state is recorded on the session branch after every change.
 */

import { randomUUID } from "node:crypto";
import type { SessionEntry } from "../../core/session-manager.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";

export type GoalStatus = "active" | "paused" | "blocked" | "usage_limited" | "complete";
export type GoalLimit = "token_budget" | "turn_budget" | "time_budget";

/** A goal and its meters. A type alias so it is JSON data for session entries. */
export type Goal = {
	goalId: string;
	revision: number;
	objective: string;
	status: GoalStatus;
	/** The session entry after which this goal's evidence starts. */
	evidenceAfter: string | null;
	turnCount: number;
	tokensUsed: number;
	activeTimeMs: number;
	/** When the goal last became active; active time accrues from here. */
	activeSince?: number;
	tokenBudget?: number;
	turnBudget?: number;
	activeTimeBudgetMs?: number;
	/** The budget that is spent: the next turn is the last one, a hand-off. */
	windDown?: GoalLimit;
	noProgressTurns: number;
	/** A `repeated` blocker reported on consecutive Goal turns, with the same reason. */
	blockedStreak?: { reason: string; turns: number };
	lastReason?: string;
	limitKind?: GoalLimit;
	/** The verifier's reason for rejecting the last proposal, for the next turn. */
	verifierFeedback?: string;
	createdAt: number;
};

/** Custom entry type of goal state changes. */
export const GOAL_ENTRY = "diffra.goal-state";

const DEFAULT_TOKEN_BUDGET = SETTINGS_DEFAULTS.goals.tokenBudget;

/** Budgets from the `goals` settings; -1 means none. */
export type GoalBudgets = { tokenBudget?: number; maxTurns?: number; maxActiveMinutes?: number };

const BUDGET_RANGES: Array<{ key: keyof GoalBudgets; max: number }> = [
	{ key: "tokenBudget", max: 300_000_000 },
	{ key: "maxTurns", max: 10_000 },
	{ key: "maxActiveMinutes", max: 10_080 },
];

/** The budgets, or an error naming the first invalid setting. Settings files are not schema-checked. */
export function checkBudgets(
	budgets: GoalBudgets | undefined,
): { kind: "valid"; budgets: GoalBudgets } | { kind: "invalid"; message: string } {
	for (const { key, max } of BUDGET_RANGES) {
		const value = budgets?.[key];
		if (value === undefined || value === -1 || (Number.isInteger(value) && value >= 1 && value <= max)) continue;
		return {
			kind: "invalid",
			message: `Invalid setting goals.${key}: ${value}. Use -1 for none or an integer from 1 to ${max}.`,
		};
	}
	return { kind: "valid", budgets: budgets ?? {} };
}

export const PAUSE_REASONS = {
	interrupt: "Interrupted by the user. Run /goal resume to continue.",
	command: "Paused with /goal pause.",
	noProgress:
		"Three Goal turns in a row recorded nothing to judge and no proposal. Resume the Goal to try again, or edit its objective into one the model can act on and then resume it.",
	turnFailure: (detail: string) =>
		`The Goal turn could not finish: ${detail.slice(0, 500)}. Run /goal resume to continue.`,
	verifierFailure: (detail: string) =>
		`The Goal verifier could not judge the proposal: ${detail.slice(0, 500)}. Run /goal resume to continue.`,
	noRoom:
		"The Goal objective and proposal reason leave the verifier request no room for evidence. Shorten the objective with /goal edit, then run /goal resume.",
	closing: "The session started closing before the turn finished. Run /goal resume to continue.",
	headlessEnded: "The headless run finished before the Goal did. Resume the Goal in a later run.",
} as const;

/** Why a Goal stops when the start of its evidence left the session branch, for example after /tree. */
export const EVIDENCE_LOST_REASON =
	"The start of this Goal's evidence is no longer on the session branch. Run /goal edit to start a new evidence window, then /goal resume.";

const LIMIT_REASONS: Record<GoalLimit, (goal: Goal) => string> = {
	token_budget: (goal) =>
		`The Goal spent its autonomous token budget (${goal.tokenBudget} tokens). Resume the Goal to authorize another budget window, or clear it.`,
	turn_budget: (goal) =>
		`The Goal ran its Goal-turn budget (${goal.turnBudget} turns). Resume the Goal to authorize another window of turns, or clear it.`,
	time_budget: (goal) =>
		`The Goal ran its active-time budget (${Math.round((goal.activeTimeBudgetMs ?? 0) / 60_000)} minutes). Resume the Goal to authorize another window of time, or clear it.`,
};

/** A new active goal with the configured budgets armed. */
export function createGoal(objective: string, evidenceAfter: string | null, budgets: GoalBudgets): Goal {
	const now = Date.now();
	const tokenBudget = budgets.tokenBudget === undefined ? DEFAULT_TOKEN_BUDGET : budgets.tokenBudget;
	return {
		goalId: randomUUID(),
		revision: 1,
		objective,
		status: "active",
		evidenceAfter,
		turnCount: 0,
		tokensUsed: 0,
		activeTimeMs: 0,
		activeSince: now,
		...(tokenBudget > 0 ? { tokenBudget } : {}),
		...(budgets.maxTurns && budgets.maxTurns > 0 ? { turnBudget: budgets.maxTurns } : {}),
		...(budgets.maxActiveMinutes && budgets.maxActiveMinutes > 0
			? { activeTimeBudgetMs: budgets.maxActiveMinutes * 60_000 }
			: {}),
		noProgressTurns: 0,
		createdAt: now,
	};
}

/** Active time including the current active stretch. */
export function activeTime(goal: Goal, now = Date.now()): number {
	return goal.activeTimeMs + (goal.status === "active" && goal.activeSince ? now - goal.activeSince : 0);
}

/** Change the status, closing or opening the active-time stretch. */
export function withStatus(goal: Goal, status: GoalStatus, reason?: string, now = Date.now()): Goal {
	const next: Goal = { ...goal, activeTimeMs: activeTime(goal, now), status };
	delete next.activeSince;
	if (status === "active") next.activeSince = now;
	if (reason === undefined) delete next.lastReason;
	else next.lastReason = reason;
	return next;
}

/** The first budget that is spent, checked in the order tokens, turns, time. */
export function spentLimit(goal: Goal, now = Date.now()): GoalLimit | undefined {
	if (goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget) return "token_budget";
	if (goal.turnBudget !== undefined && goal.turnCount >= goal.turnBudget) return "turn_budget";
	if (goal.activeTimeBudgetMs !== undefined && activeTime(goal, now) >= goal.activeTimeBudgetMs) return "time_budget";
	return undefined;
}

/** Stop a goal whose wind-down turn finished. */
export function limitGoal(goal: Goal, limit: GoalLimit): Goal {
	const next: Goal = { ...withStatus(goal, "usage_limited", LIMIT_REASONS[limit](goal)), limitKind: limit };
	delete next.windDown;
	return next;
}

/** Resume: the spent budget gets another window ahead of its meter. Meters are never reset. */
export function resumeGoal(goal: Goal, budgets: GoalBudgets): Goal {
	const spent = goal.limitKind ?? goal.windDown ?? spentLimit(goal);
	const next = withStatus(spent ? rearm(goal, spent, budgets) : goal, "active");
	delete next.limitKind;
	delete next.windDown;
	next.noProgressTurns = 0;
	return next;
}

/** Edit: a new objective and evidence window. A spent budget is re-armed; the status stays. */
export function editGoal(goal: Goal, objective: string, evidenceAfter: string | null, budgets: GoalBudgets): Goal {
	const spent = goal.limitKind ?? goal.windDown ?? spentLimit(goal);
	const next: Goal = {
		...(spent ? rearm(goal, spent, budgets) : goal),
		revision: goal.revision + 1,
		objective,
		evidenceAfter,
		noProgressTurns: 0,
	};
	delete next.lastReason;
	delete next.windDown;
	delete next.blockedStreak;
	delete next.verifierFeedback;
	return next;
}

/** Move a spent ceiling ahead of its meter by the configured window; -1 or no setting removes it. */
function rearm(goal: Goal, limit: GoalLimit, budgets: GoalBudgets): Goal {
	const next = { ...goal };
	switch (limit) {
		case "token_budget":
			if (budgets.tokenBudget === -1) delete next.tokenBudget;
			else next.tokenBudget = goal.tokensUsed + (budgets.tokenBudget ?? DEFAULT_TOKEN_BUDGET);
			return next;
		case "turn_budget":
			if (budgets.maxTurns === undefined || budgets.maxTurns === -1) delete next.turnBudget;
			else next.turnBudget = goal.turnCount + budgets.maxTurns;
			return next;
		case "time_budget":
			if (budgets.maxActiveMinutes === undefined || budgets.maxActiveMinutes === -1) delete next.activeTimeBudgetMs;
			else next.activeTimeBudgetMs = activeTime(goal) + budgets.maxActiveMinutes * 60_000;
			return next;
	}
}

/** The goal recorded on `branch`; `null` when it was cleared, undefined when none was ever set. */
export function readGoal(branch: readonly SessionEntry[]): Goal | null | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type === "custom" && entry.customType === GOAL_ENTRY) return (entry.data as { goal: Goal | null }).goal;
	}
	return undefined;
}

/** Token counts the way the footer shows them: 950, 1.2k, 30.0m. */
export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
	return `${(count / 1_000_000).toFixed(1)}m`;
}

/** Durations as 45s, 12m, 2h 5m. */
export function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The status card: title, meters, objective, and reason. `activeMs` is the active time to show. */
export function goalCard(goal: Goal, verifying: boolean, activeMs: number): string {
	const titles: Record<GoalStatus, string> = {
		active: "Goal active",
		paused: "Goal paused",
		blocked: "Goal blocked",
		usage_limited: "Goal usage limited",
		complete: "Goal complete",
	};
	const meters = [
		goal.turnCount > 0
			? `${goal.turnCount}${goal.turnBudget ? `/${goal.turnBudget}` : ""} ${(goal.turnBudget ?? goal.turnCount) === 1 ? "turn" : "turns"}`
			: "",
		activeMs >= 1000
			? `${formatDuration(activeMs)}${goal.activeTimeBudgetMs ? `/${formatDuration(goal.activeTimeBudgetMs)}` : ""}`
			: "",
		goal.tokensUsed > 0
			? `${formatTokens(goal.tokensUsed)}${goal.tokenBudget ? `/${formatTokens(goal.tokenBudget)}` : ""} tokens`
			: "",
	].filter(Boolean);
	const lines = [verifying ? "Goal checking" : titles[goal.status]];
	if (meters.length > 0) lines.push(meters.join(" · "));
	lines.push(`Goal: ${goal.objective}`);
	if (goal.lastReason && (goal.status !== "active" || verifying)) lines.push(`Reason: ${goal.lastReason}`);
	return lines.join("\n");
}
