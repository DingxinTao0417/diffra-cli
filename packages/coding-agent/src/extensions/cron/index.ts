/**
 * Scheduled prompts and `/loop` as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCronExtension()` to their extension factories.
 *
 * The model schedules prompts with `cron_create` and paces self-paced loops with `loop_wakeup`;
 * `/loop` runs a prompt now and again on an interval or at the model's pace. Due prompts run only
 * while Diffra is idle, one turn each. Everything is session-only: quitting cancels it.
 */

import { Text } from "@diffra-ai/tui";
import { getAgentDir } from "../../config.ts";
import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { intervalToCron, parseLoopArgs } from "./loop-args.ts";
import {
	AUTONOMOUS_CRON,
	AUTONOMOUS_DYNAMIC,
	autonomousTick,
	LOOP_FILE_CRON,
	LOOP_FILE_DYNAMIC,
	loopFileTick,
	readLoopFile,
	selfPacedPrompt,
} from "./loop-texts.ts";
import { CronScheduler, type DueFire } from "./scheduler.ts";
import {
	CRON_TOOL_NAMES,
	type CronToolHost,
	createCronCreateToolDefinition,
	createCronDeleteToolDefinition,
	createCronListToolDefinition,
	createLoopWakeupToolDefinition,
	listText,
} from "./tools.ts";

/** Details of a scheduled or `/loop` prompt in the transcript: the line drawn for it. */
export type LoopMessageDetails = { label: string };

export const LOOP_MESSAGE_TYPE = "loop-prompt";
const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_DAYS = SETTINGS_DEFAULTS.experimental.cronRecurringMaxAgeDays;
const TICK_MS = 1000;
const DISABLED_MESSAGE =
	"Scheduled tasks are off: the experimental.cron setting is false or DIFFRA_DISABLE_CRON is set.";

/** Create the scheduled-tasks extension. */
export function createCronExtension(): ExtensionFactory {
	return (diffra) => {
		const scheduler = new CronScheduler();
		const queue: DueFire[] = [];
		let enabled = false;
		let maxAgeMs = DEFAULT_MAX_AGE_DAYS * DAY_MS;
		let context: ExtensionContext | undefined;
		let timer: ReturnType<typeof setInterval> | undefined;
		// The model has the autonomous guidance and this loop.md text since the last compaction.
		let guidanceDelivered = false;
		let deliveredLoopFile: string | undefined;

		const host: CronToolHost = { scheduler, maxAgeMs: () => maxAgeMs };
		diffra.registerTool(createCronCreateToolDefinition(host));
		diffra.registerTool(createCronListToolDefinition(host));
		diffra.registerTool(createCronDeleteToolDefinition(host));
		diffra.registerTool(createLoopWakeupToolDefinition(host));

		diffra.registerMessageRenderer<LoopMessageDetails>(LOOP_MESSAGE_TYPE, (message, _options, theme) =>
			message.details ? new Text(theme.fg("muted", message.details.label), 1, 0) : undefined,
		);

		diffra.on("session_start", (_event, ctx) => {
			context = ctx;
			const settings = diffra.getSettings().experimental;
			enabled = settings?.cron !== false && !process.env.DIFFRA_DISABLE_CRON;
			maxAgeMs = maxAgeDays(settings?.cronRecurringMaxAgeDays) * DAY_MS;
			if (!enabled) {
				diffra.setActiveTools(diffra.getActiveTools().filter((name) => !CRON_TOOL_NAMES.includes(name)));
				return;
			}
			timer ??= setInterval(tick, TICK_MS);
			timer.unref();
		});

		diffra.on("session_shutdown", (event) => {
			if (timer) clearInterval(timer);
			timer = undefined;
			context = undefined;
			queue.length = 0;
			const active = listText(scheduler.jobList(), scheduler.pendingWakeup());
			const count = scheduler.clear();
			// The terminal UI has stopped by now on an interactive quit, so the summary stays readable.
			if (event.reason === "quit" && count > 0) {
				process.stderr.write(`Session ending. ${count} active loop(s) cancelled:\n${active}\n`);
			}
		});

		diffra.on("session_compact", () => {
			guidanceDelivered = false;
			deliveredLoopFile = undefined;
		});

		diffra.on("agent_settled", (event, ctx) => {
			// Interrupting a turn ends a self-paced loop; cron jobs keep running.
			if (event.aborted) scheduler.cancelWakeup();
			deliverNext(ctx);
		});

		function tick(): void {
			queue.push(...scheduler.due(Date.now()));
			if (context) deliverNext(context);
		}

		/** Due prompts wait for an idle session and run one turn at a time. */
		function deliverNext(ctx: ExtensionContext): void {
			if (queue.length === 0 || !ctx.isIdle() || ctx.hasPendingMessages()) return;
			const fire = queue.shift();
			if (!fire) return;
			run(resolve(fire.prompt, ctx), `${fire.kind === "cron" ? "Cron" : "Loop"}: ${preview(fire.prompt)}`, ctx);
		}

		/** A sentinel becomes the autonomous or loop.md tick; other prompts are used as they are. */
		function resolve(prompt: string, ctx: ExtensionContext): string {
			switch (prompt.trim()) {
				case AUTONOMOUS_CRON:
					return autonomous("cron");
				case AUTONOMOUS_DYNAMIC:
					return autonomous("dynamic");
				case LOOP_FILE_CRON:
					return loopFile("cron", ctx);
				case LOOP_FILE_DYNAMIC:
					return loopFile("dynamic", ctx);
				default:
					return prompt;
			}
		}

		function autonomous(pacing: "cron" | "dynamic"): string {
			const text = autonomousTick(pacing, !guidanceDelivered);
			guidanceDelivered = true;
			return text;
		}

		/** The task list in full when it is new or changed, else a reminder; no file falls back to autonomous. */
		function loopFile(pacing: "cron" | "dynamic", ctx: ExtensionContext): string {
			const file = readLoopFile(ctx.cwd, getAgentDir(), ctx.isProjectTrusted());
			if (!file) return autonomous(pacing);
			const full = file.content !== deliveredLoopFile;
			deliveredLoopFile = file.content;
			return loopFileTick(file, pacing, full);
		}

		/** Start a turn with `text`, or queue it after the running one. A slash command runs as that command. */
		function run(text: string, label: string, ctx: ExtensionContext): void {
			const busy = !ctx.isIdle();
			if (text.startsWith("/")) {
				ctx.ui.notify(label, "info");
				diffra.sendUserMessage(text, { expandPromptTemplates: true, ...(busy ? { deliverAs: "followUp" } : {}) });
				return;
			}
			diffra.sendMessage<LoopMessageDetails>(
				{ customType: LOOP_MESSAGE_TYPE, content: text, display: true, details: { label } },
				{ triggerTurn: true, ...(busy ? { deliverAs: "followUp" } : {}) },
			);
		}

		diffra.registerCommand("loop", {
			description:
				"Run a prompt now and again later: /loop check the build, /loop 5m check the build, /loop check the PR every 30m, /loop list, /loop clear",
			getArgumentCompletions: (prefix) =>
				prefix.includes(" ")
					? null
					: ["list", "clear"].filter((word) => word.startsWith(prefix)).map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				if (!enabled) return ctx.ui.notify(DISABLED_MESSAGE, "error");
				const request = parseLoopArgs(args);
				switch (request.kind) {
					case "list":
						return ctx.ui.notify(listText(scheduler.jobList(), scheduler.pendingWakeup()), "info");
					case "clear": {
						const count = scheduler.clear();
						return ctx.ui.notify(`Cancelled ${count} ${count === 1 ? "job" : "jobs"}.`, "info");
					}
					case "fixed": {
						const cadence = intervalToCron(request.count, request.unit);
						if (cadence.kind === "invalid") return ctx.ui.notify(cadence.message, "error");
						const prompt = loopPrompt(request.prompt, AUTONOMOUS_CRON, LOOP_FILE_CRON);
						const created = scheduler.create(
							{ cron: cadence.cron, prompt, recurring: true },
							Date.now(),
							maxAgeMs,
						);
						if (created.kind === "error")
							return ctx.ui.notify(`Error creating cron job: ${created.message}`, "error");
						ctx.ui.notify(
							[
								`Scheduled ${created.job.id}: ${describe(prompt)} ${cadence.every} (${cadence.cron}).`,
								cadence.note,
								`Session-only; ${maxAgeMs > 0 ? `expires after ${maxAgeMs / DAY_MS} days` : "never expires"}. Cancel it with /loop clear.`,
							]
								.filter(Boolean)
								.join("\n"),
							"info",
						);
						return run(resolve(prompt, ctx), `Loop: ${preview(request.prompt || describe(prompt))}`, ctx);
					}
					case "self-paced": {
						const prompt = loopPrompt(request.prompt, AUTONOMOUS_DYNAMIC, LOOP_FILE_DYNAMIC);
						if (prompt !== request.prompt) {
							ctx.ui.notify(`Running ${describe(prompt)} at the model's pace.`, "info");
							return run(resolve(prompt, ctx), `Loop: ${describe(prompt)}`, ctx);
						}
						if (prompt.startsWith("/")) {
							// The command runs as this turn's input; the protocol rides along with it.
							diffra.sendMessage(
								{ customType: LOOP_MESSAGE_TYPE, content: selfPacedPrompt(prompt), display: false },
								{ deliverAs: "nextTurn" },
							);
							return run(prompt, `Loop: ${preview(prompt)}`, ctx);
						}
						return run(selfPacedPrompt(prompt), `Loop: ${preview(prompt)}`, ctx);
					}
				}
			},
		});
	};
}

/** The prompt to schedule: a sentinel for an autonomous loop or a loop over loop.md. */
function loopPrompt(prompt: string, autonomousSentinel: string, loopFileSentinel: string): string {
	if (prompt === "") return autonomousSentinel;
	return /\bloop\.md\b/i.test(prompt) ? loopFileSentinel : prompt;
}

/** A prompt or sentinel in plain words. */
function describe(prompt: string): string {
	switch (prompt) {
		case AUTONOMOUS_CRON:
		case AUTONOMOUS_DYNAMIC:
			return "an autonomous loop on your work";
		case LOOP_FILE_CRON:
		case LOOP_FILE_DYNAMIC:
			return "a loop over your loop.md task list";
		default:
			return `"${preview(prompt)}"`;
	}
}

function preview(prompt: string): string {
	const line = prompt.replace(/\s+/g, " ").trim();
	return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

/** Days a recurring job lives: `DIFFRA_CRON_MAX_AGE_DAYS`, then the setting, then 7; 0 means no limit. */
function maxAgeDays(setting: number | undefined): number {
	for (const value of [process.env.DIFFRA_CRON_MAX_AGE_DAYS, setting]) {
		if (value === undefined || value === "") continue;
		const days = Number(value);
		if (days === 0 || days === Number.POSITIVE_INFINITY) return 0;
		if (Number.isFinite(days) && days > 0) return days;
	}
	return DEFAULT_MAX_AGE_DAYS;
}

export default createCronExtension();
