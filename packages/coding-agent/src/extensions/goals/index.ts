/**
 * Goals as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createGoalsExtension()` to their extension factories.
 *
 * `/goal <objective>` sets a Goal. After each turn the runtime starts the next one with a
 * continuation prompt, until the model proposes with `update_goal` that the Goal is complete or
 * blocked and an independent verifier accepts it, or the user pauses or clears it, or a budget, a
 * failure, or three idle turns in a row stop it. Each change of the Goal is recorded on the
 * session branch and drawn as a card in the transcript.
 */

import { Text } from "@diffra-ai/tui";
import type { ExtensionCommandContext, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import type { ThemeColor } from "../../modes/interactive/theme/theme.ts";
import { collectEvidence, GOAL_CONTINUATION_TYPE } from "./evidence.ts";
import { continuationPrompt, PAUSED_REMINDER } from "./prompts.ts";
import {
	activeTime,
	checkBudgets,
	createGoal,
	EVIDENCE_LOST_REASON,
	editGoal,
	formatDuration,
	formatTokens,
	GOAL_ENTRY,
	type Goal,
	type GoalStatus,
	goalCard,
	limitGoal,
	PAUSE_REASONS,
	readGoal,
	resumeGoal,
	spentLimit,
	withStatus,
} from "./state.ts";
import {
	createGetGoalToolDefinition,
	createUpdateGoalToolDefinition,
	GET_GOAL_TOOL_NAME,
	type GoalToolHost,
	UPDATE_GOAL_TOOL_NAME,
} from "./tools.ts";
import { type GoalProposal, verifyProposal } from "./verifier.ts";

/** Why a goal-state entry was recorded. */
export type GoalCause =
	| "set"
	| "replace"
	| "edit"
	| "pause"
	| "resume"
	| "clear"
	| "turn"
	| "wind_down"
	| "verifier_accept"
	| "verifier_reject"
	| "usage_limit";

/** Data of a goal-state entry. A type alias so it is JSON data. */
export type GoalEntryData = { cause: GoalCause; goal: Goal | null };

/** A `/goal` command, parsed. */
export type GoalCommand =
	| { kind: "status" }
	| { kind: "set"; objective: string }
	| { kind: "edit"; objective: string }
	| { kind: "pause" }
	| { kind: "resume" }
	| { kind: "clear" }
	| { kind: "invalid"; message: string };

/** A running Goal turn: one run while the Goal is active, and what it recorded. */
interface GoalTurn {
	goalId: string;
	/** Started by the runtime's continuation prompt rather than a user message. */
	continuation: boolean;
	windDown: boolean;
	tokens: number;
	/** A tool other than the Goal tools returned a result. */
	evidence: boolean;
	proposal?: GoalProposal;
	ready: boolean;
	streak: number;
}

const STATUS_KEY = "goal";
const PAUSED_REMINDER_TYPE = "goal-paused-reminder";
const NO_PROGRESS_TURN_LIMIT = 3;
const REPEATED_BLOCKER_TURNS = 3;
const CLEAR_KEYWORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);
const GOAL_TOOL_NAMES = [GET_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME];
/** Entries that only update meters or arm the last turn draw no card. */
const SILENT_CAUSES = new Set<GoalCause>(["turn", "wind_down", "verifier_reject"]);
const TRUST_MESSAGE = "/goal is only available in trusted workspaces. Trust this folder with /trust and try again.";

/** Create the Goals extension. */
export function createGoalsExtension(): ExtensionFactory {
	return (diffra) => {
		let goal: Goal | undefined;
		let turn: GoalTurn | undefined;
		let verifying = false;
		let objectiveChanged = false;
		let stopped = true;
		let abort = new AbortController();
		let statusContext: ExtensionContext | undefined;
		let statusTimer: ReturnType<typeof setInterval> | undefined;
		const headlessWaiters: Array<() => void> = [];

		const host: GoalToolHost = {
			goal: () => goal,
			inGoalTurn: () => turn !== undefined && turn.goalId === goal?.goalId,
			recordProposal(proposal) {
				if (!turn || !goal)
					return { kind: "refused", error: "update_goal works only during a turn of an active Goal." };
				if (turn.proposal) return { kind: "refused", error: "A Goal proposal is already recorded for this turn." };
				turn.proposal = proposal;
				turn.streak =
					proposal.blockerKind === "repeated"
						? goal.blockedStreak?.reason === proposal.reason
							? goal.blockedStreak.turns + 1
							: 1
						: 0;
				turn.ready = proposal.blockerKind !== "repeated" || turn.streak >= REPEATED_BLOCKER_TURNS;
				return { kind: "recorded", ready: turn.ready, streak: turn.streak };
			},
		};
		diffra.registerTool(createGetGoalToolDefinition(host));
		diffra.registerTool(createUpdateGoalToolDefinition(host));

		diffra.registerEntryRenderer<GoalEntryData>(GOAL_ENTRY, (entry, _options, theme) => {
			const data = entry.data;
			if (!data || SILENT_CAUSES.has(data.cause)) return undefined;
			if (!data.goal) return new Text(theme.fg("muted", "Goal cleared"), 1, 0);
			const [title, ...rest] = goalCard(data.goal, false, data.goal.activeTimeMs).split("\n");
			const body = rest.length > 0 ? `\n${theme.fg("muted", rest.join("\n"))}` : "";
			return new Text(`${theme.fg(STATUS_COLORS[data.goal.status], theme.bold(title))}${body}`, 1, 0);
		});

		diffra.on("session_start", (_event, ctx) => {
			stopped = false;
			abort = new AbortController();
			turn = undefined;
			verifying = false;
			objectiveChanged = false;
			statusContext = ctx;
			const restored = readGoal(ctx.sessionManager.getBranch()) ?? undefined;
			// Time while the session was closed is not active time.
			goal = restored?.status === "active" ? { ...restored, activeSince: Date.now() } : restored;
			syncTools();
			updateStatus();
			if (goal?.status === "active" && !isHeadless(ctx)) scheduleContinuation(ctx);
		});

		diffra.on("session_shutdown", () => {
			if (goal?.status === "active" && (turn || verifying)) pause(PAUSE_REASONS.closing);
			stopped = true;
			abort.abort();
			if (statusTimer) clearInterval(statusTimer);
			statusTimer = undefined;
			releaseHeadless();
		});

		diffra.on("before_agent_start", (event) => {
			if (goal?.status === "active") {
				turn = {
					goalId: goal.goalId,
					continuation: event.messageType === "custom" && event.message.customType === GOAL_CONTINUATION_TYPE,
					windDown: goal.windDown !== undefined,
					tokens: 0,
					evidence: false,
					ready: false,
					streak: 0,
				};
				return undefined;
			}
			turn = undefined;
			if (goal?.status !== "paused" || event.messageType !== "user") return undefined;
			return { message: { customType: PAUSED_REMINDER_TYPE, content: PAUSED_REMINDER, display: false } };
		});

		diffra.on("turn_end", (event) => {
			if (!turn) return undefined;
			if (event.message.role === "assistant") turn.tokens += event.message.usage.totalTokens;
			for (const result of event.toolResults) {
				if (!GOAL_TOOL_NAMES.includes(result.toolName)) turn.evidence = true;
				// Foreground subagents spend on the Goal's behalf; other side requests do not count.
				if (result.toolName === "agent" && result.usage) turn.tokens += result.usage.totalTokens;
			}
			return undefined;
		});

		diffra.on("agent_settled", (event, ctx) => {
			const finished = turn;
			turn = undefined;
			if (!finished || !goal || goal.goalId !== finished.goalId) {
				// A run that started before the Goal was set or replaced.
				if (goal?.status === "active" && !verifying) scheduleContinuation(ctx);
				return;
			}
			goal = { ...goal, turnCount: goal.turnCount + 1, tokensUsed: goal.tokensUsed + finished.tokens };
			// A continuation turn has shown the verifier's feedback to the model.
			if (finished.continuation) delete goal.verifierFeedback;
			if (finished.proposal?.blockerKind === "repeated") {
				goal.blockedStreak = { reason: finished.proposal.reason, turns: finished.streak };
			} else delete goal.blockedStreak;
			if (goal.status !== "active") return persist("turn");
			if (event.aborted) return pause(PAUSE_REASONS.interrupt);
			const failure = turnFailure(ctx);
			if (failure) return pause(PAUSE_REASONS.turnFailure(failure));
			if (finished.ready && finished.proposal) return void verify(finished, finished.proposal, ctx);
			advance(finished, ctx);
		});

		/** After a turn without an accepted proposal: wind down, stop, pause for no progress, or go on. */
		function advance(finished: GoalTurn, ctx: ExtensionContext): void {
			if (!goal) return;
			if (finished.windDown && goal.windDown) {
				goal = limitGoal(goal, goal.windDown);
				persist("usage_limit");
				return;
			}
			const spent = spentLimit(goal);
			const idle = finished.continuation && !finished.evidence && !finished.proposal;
			goal = { ...goal, noProgressTurns: idle ? goal.noProgressTurns + 1 : 0 };
			// A spent budget is owed its wind-down turn before a no-progress pause.
			if (spent) goal.windDown = spent;
			if (!spent && goal.noProgressTurns >= NO_PROGRESS_TURN_LIMIT) {
				pause(PAUSE_REASONS.noProgress);
				return;
			}
			persist(spent ? "wind_down" : "turn");
			scheduleContinuation(ctx);
		}

		/** Let the verifier judge `proposal`; only its acceptance changes the Goal's status. */
		async function verify(finished: GoalTurn, proposal: GoalProposal, ctx: ExtensionContext): Promise<void> {
			const target = goal;
			if (!target) return;
			const records = collectEvidence(ctx.sessionManager.getBranch(), target.evidenceAfter);
			if (!records) {
				goal = withStatus(target, "usage_limited", EVIDENCE_LOST_REASON);
				return persist("usage_limit");
			}
			const model = resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model);
			if (!model) return pause(PAUSE_REASONS.verifierFailure("no model is available"));
			verifying = true;
			persist("turn");
			const outcome = await verifyProposal(target, proposal, records, model, ctx.modelRegistry, abort.signal);
			verifying = false;
			if (stopped || goal?.goalId !== target.goalId || goal.revision !== target.revision) return updateStatus();
			if (outcome.kind !== "no_room") goal = { ...goal, tokensUsed: goal.tokensUsed + outcome.tokens };
			delete goal.blockedStreak;
			// The user paused or stopped the Goal while it was being checked.
			if (goal.status !== "active") return persist("turn");
			switch (outcome.kind) {
				case "no_room":
					return pause(PAUSE_REASONS.noRoom);
				case "failed":
					return pause(PAUSE_REASONS.verifierFailure(outcome.detail));
				case "verdict":
					if (outcome.decision === "accept") {
						goal = withStatus(goal, proposal.status, outcome.reason);
						delete goal.verifierFeedback;
						return persist("verifier_accept");
					}
					goal = { ...goal, verifierFeedback: outcome.reason };
					persist("verifier_reject");
					return advance(finished, ctx);
			}
		}

		/** Start the next Goal turn once nothing else runs; a queued user message goes first. */
		function scheduleContinuation(ctx: ExtensionContext): void {
			setTimeout(() => {
				if (stopped || verifying || turn || goal?.status !== "active") return;
				if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
				if (isHeadless(ctx) && headlessWaiters.length === 0) return pause(PAUSE_REASONS.headlessEnded);
				const prompt = continuationPrompt(goal, { objectiveChanged, verifierFeedback: goal.verifierFeedback });
				objectiveChanged = false;
				diffra.sendMessage(
					{
						customType: GOAL_CONTINUATION_TYPE,
						content: prompt,
						display: false,
						details: { goalId: goal.goalId, revision: goal.revision },
					},
					{ triggerTurn: true },
				);
			}, 0);
		}

		function pause(reason: string): void {
			if (!goal) return;
			goal = withStatus(goal, "paused", reason);
			persist("pause");
		}

		/** Record the Goal on the branch, with its active time folded in, and update tools and status. */
		function persist(cause: GoalCause): void {
			if (stopped) return;
			if (goal) {
				const now = Date.now();
				goal = { ...goal, activeTimeMs: activeTime(goal, now) };
				if (goal.status === "active") goal.activeSince = now;
				else delete goal.activeSince;
			}
			diffra.appendEntry<GoalEntryData>(GOAL_ENTRY, { cause, goal: goal ?? null });
			syncTools();
			updateStatus();
			if (goal?.status !== "active") releaseHeadless();
		}

		/** The Goal tools are declared to the model only while a Goal is active. */
		function syncTools(): void {
			const active = diffra.getActiveTools();
			if (goal?.status === "active") {
				const missing = GOAL_TOOL_NAMES.filter((name) => !active.includes(name));
				if (missing.length > 0) diffra.setActiveTools([...active, ...missing]);
			} else if (active.some((name) => GOAL_TOOL_NAMES.includes(name))) {
				diffra.setActiveTools(active.filter((name) => !GOAL_TOOL_NAMES.includes(name)));
			}
		}

		/** The footer pill: state, spend, and active time, refreshed every second while active. */
		function updateStatus(): void {
			const ctx = statusContext;
			if (!ctx?.hasUI || stopped) return;
			ctx.ui.setStatus(STATUS_KEY, goal ? statusText(goal, verifying, ctx) : undefined);
			const ticking = goal?.status === "active";
			if (ticking && !statusTimer) {
				statusTimer = setInterval(updateStatus, 1000);
				statusTimer.unref();
			} else if (!ticking && statusTimer) {
				clearInterval(statusTimer);
				statusTimer = undefined;
			}
		}

		function releaseHeadless(): void {
			for (const resolve of headlessWaiters.splice(0)) resolve();
		}

		/** In print and JSON mode the command waits for the Goal to stop, so one run drives it. */
		async function waitForGoal(ctx: ExtensionCommandContext): Promise<void> {
			if (!isHeadless(ctx) || goal?.status !== "active") return;
			await new Promise<void>((resolve) => headlessWaiters.push(resolve));
			await ctx.waitForIdle();
		}

		diffra.registerCommand("goal", {
			description:
				"Set or control a session goal: [<objective> | set <objective> | edit <objective> | pause | resume | clear]",
			getArgumentCompletions: (prefix) =>
				prefix.includes(" ")
					? null
					: ["set", "edit", "pause", "resume", "clear"]
							.filter((word) => word.startsWith(prefix))
							.map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				const command = parseGoalCommand(args);
				switch (command.kind) {
					case "invalid":
						return ctx.ui.notify(command.message, "error");
					case "status":
						return ctx.ui.notify(goal ? goalCard(goal, verifying, activeTime(goal)) : "No Goal set.", "info");
					case "clear":
						if (!goal) return;
						goal = undefined;
						objectiveChanged = false;
						return persist("clear");
					case "pause":
						if (!goal) return ctx.ui.notify("Cannot pause: no Goal is active.", "error");
						if (goal.status !== "active") return ctx.ui.notify("Only an active Goal can be paused.", "error");
						return pause(PAUSE_REASONS.command);
				}
				if (!ctx.isProjectTrusted()) return ctx.ui.notify(TRUST_MESSAGE, "error");
				const budgets = checkBudgets(diffra.getSettings().goals);
				if (budgets.kind === "invalid") return ctx.ui.notify(budgets.message, "error");
				const leaf = ctx.sessionManager.getLeafId();
				switch (command.kind) {
					case "set": {
						const cause = goal ? "replace" : "set";
						goal = createGoal(command.objective, leaf, budgets.budgets);
						objectiveChanged = false;
						persist(cause);
						break;
					}
					case "edit":
						if (!goal) return ctx.ui.notify("Cannot edit: no Goal is active.", "error");
						if (goal.status === "complete") return ctx.ui.notify("A completed Goal cannot be edited.", "error");
						goal = editGoal(goal, command.objective, leaf, budgets.budgets);
						objectiveChanged = true;
						persist("edit");
						break;
					case "resume":
						if (!goal) return ctx.ui.notify("Cannot resume: no Goal is active.", "error");
						if (goal.status === "complete") return ctx.ui.notify("A completed Goal cannot be resumed.", "error");
						if (goal.status === "active") return ctx.ui.notify("An active Goal cannot be resumed.", "error");
						goal = resumeGoal(goal, budgets.budgets);
						persist("resume");
						break;
				}
				scheduleContinuation(ctx);
				await waitForGoal(ctx);
			},
		});
	};
}

/** Parse `/goal` arguments. A lone keyword is a command; any other text is an objective to set. */
export function parseGoalCommand(args: string): GoalCommand {
	const text = args.trim();
	if (text === "") return { kind: "status" };
	const first = text.split(/\s/, 1)[0];
	const word = first.toLowerCase();
	const rest = collapseLines(text.slice(first.length).trim());
	if (word === "set" || word === "edit") {
		if (rest === "") return { kind: "invalid", message: `\`/goal ${word}\` requires an objective.` };
		return { kind: word, objective: rest };
	}
	if (rest === "") {
		if (word === "pause") return { kind: "pause" };
		if (word === "resume") return { kind: "resume" };
		if (CLEAR_KEYWORDS.has(word)) return { kind: "clear" };
	}
	return { kind: "set", objective: collapseLines(text) };
}

/** Objectives are resent every turn, so line breaks become spaces. */
function collapseLines(text: string): string {
	return text.replace(/\s*\r?\n\s*/g, " ");
}

function isHeadless(ctx: ExtensionContext): boolean {
	return ctx.mode === "print" || ctx.mode === "json";
}

/** The error of a run whose last response failed, after any retries. */
function turnFailure(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		return entry.message.stopReason === "error"
			? (entry.message.errorMessage ?? "the model request failed")
			: undefined;
	}
	return undefined;
}

const STATUS_COLORS: Record<GoalStatus, ThemeColor> = {
	active: "accent",
	paused: "warning",
	blocked: "error",
	usage_limited: "warning",
	complete: "success",
};

const STATUS_LABELS: Record<GoalStatus, string | undefined> = {
	active: "◎ goal active",
	paused: "! goal paused",
	blocked: "✕ goal blocked",
	usage_limited: "! goal usage limited",
	complete: undefined,
};

/** The footer text of a Goal: hidden once complete. */
function statusText(goal: Goal, verifying: boolean, ctx: ExtensionContext): string | undefined {
	const label = verifying && goal.status === "active" ? "○ goal checking" : STATUS_LABELS[goal.status];
	if (!label) return undefined;
	const spend =
		goal.tokensUsed > 0
			? ` · ${formatTokens(goal.tokensUsed)}${goal.tokenBudget === undefined ? "" : `/${formatTokens(goal.tokenBudget)}`}`
			: "";
	const elapsed = activeTime(goal);
	const time = elapsed >= 1000 ? ` · ${formatDuration(elapsed)}` : "";
	return ctx.ui.theme.fg(verifying ? "muted" : STATUS_COLORS[goal.status], `${label}${spend}${time}`);
}

export default createGoalsExtension();
