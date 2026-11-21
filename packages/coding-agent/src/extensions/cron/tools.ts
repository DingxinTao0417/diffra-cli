/**
 * The scheduling tools: `cron_create`, `cron_list`, and `cron_delete` manage session-only cron jobs;
 * `loop_wakeup` sets the next tick of a self-paced loop.
 */

import { Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import {
	type CronJob,
	type CronScheduler,
	type LoopWakeup,
	WAKEUP_MAX_SECONDS,
	WAKEUP_MIN_SECONDS,
} from "./scheduler.ts";

export const CRON_CREATE_TOOL_NAME = "cron_create";
export const CRON_LIST_TOOL_NAME = "cron_list";
export const CRON_DELETE_TOOL_NAME = "cron_delete";
export const LOOP_WAKEUP_TOOL_NAME = "loop_wakeup";
export const CRON_TOOL_NAMES = [
	CRON_CREATE_TOOL_NAME,
	CRON_LIST_TOOL_NAME,
	CRON_DELETE_TOOL_NAME,
	LOOP_WAKEUP_TOOL_NAME,
];

/** Same-host access to the scheduler and its settings. */
export interface CronToolHost {
	scheduler: CronScheduler;
	/** How long recurring jobs live, in ms; 0 for no limit. */
	maxAgeMs(): number;
}

const cronCreateSchema = Type.Object(
	{
		cron: Type.String({
			description:
				'Five-field cron expression in local time: "minute hour day-of-month month day-of-week", e.g. "*/5 * * * *" for every 5 minutes or "30 14 25 12 *" for 14:30 on 25 December.',
		}),
		prompt: Type.String({ description: "The prompt to run at each fire. A slash command runs as that command." }),
		recurring: Type.Optional(
			Type.Boolean({
				description: "true (default): fire at every match until deleted or expired. false: fire once, then delete.",
			}),
		),
		durable: Type.Optional(
			Type.Boolean({ description: "Persist across restarts. Not supported in standalone sessions." }),
		),
	},
	{ additionalProperties: false },
);

const CRON_CREATE_DESCRIPTION = `Schedule a prompt to run later in this session, once or on a recurring cron schedule. Times are local.

- For a one-shot reminder ("in 20 minutes", "at 3pm"), pin minute, hour, day of month, and month to the target time and set recurring to false.
- For recurring work use a recurring job; it expires after the configured limit (7 days by default) and fires one last time then.
- Prefer minutes other than :00 and :30 when the exact minute does not matter, so jobs do not all fire at once. Recurring jobs fire up to 10% of their period late (at most 15 minutes); one-shots on :00 or :30 up to 90 seconds early.
- Jobs fire only while Diffra is idle, each as its own turn, and end with the session. Use durable only when the user explicitly asks for persistence.
- At most 50 jobs.`;

/** `cron_create`: validate and add a job. */
export function createCronCreateToolDefinition(host: CronToolHost): ToolDefinition<typeof cronCreateSchema> {
	return {
		name: CRON_CREATE_TOOL_NAME,
		label: "CronCreate",
		description: CRON_CREATE_DESCRIPTION,
		parameters: cronCreateSchema,
		async execute(_toolCallId, params) {
			if (params.durable)
				throw new Error("Error creating cron job: Durable cron jobs are not supported in standalone sessions.");
			const recurring = params.recurring !== false;
			const created = host.scheduler.create(
				{ cron: params.cron, prompt: params.prompt, recurring },
				Date.now(),
				host.maxAgeMs(),
			);
			if (created.kind === "error") throw new Error(`Error creating cron job: ${created.message}`);
			const where = "Session-only (not written to disk, ends when the session ends).";
			const text = recurring
				? `Scheduled recurring job ${created.job.id} (${created.job.cron}). ${where} ${expiryText(host.maxAgeMs())}`
				: `Scheduled one-shot task ${created.job.id} (${created.job.cron}). ${where} It will fire once then auto-delete.`;
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}

/** How long recurring jobs live, in words. */
export function expiryText(maxAgeMs: number): string {
	if (maxAgeMs <= 0) return "Never auto-expires. Use cron_delete to cancel it.";
	const days = maxAgeMs / 86_400_000;
	return `Auto-expires after ${days} ${days === 1 ? "day" : "days"}. Use cron_delete to cancel sooner.`;
}

const cronListSchema = Type.Object({});

/** `cron_list`: one line per job and the pending wakeup. */
export function createCronListToolDefinition(host: CronToolHost): ToolDefinition<typeof cronListSchema> {
	return {
		name: CRON_LIST_TOOL_NAME,
		label: "CronList",
		description: "List the scheduled cron jobs and the pending loop wakeup of this session.",
		parameters: cronListSchema,
		annotations: { readOnlyHint: true },
		async execute() {
			return {
				content: [{ type: "text", text: listText(host.scheduler.jobList(), host.scheduler.pendingWakeup()) }],
				details: undefined,
			};
		},
	};
}

/** Lines of `id — schedule (type) [session-only]: prompt`. */
export function listText(jobs: readonly CronJob[], wakeup: LoopWakeup | undefined): string {
	const lines = jobs.map(
		(job) => `${job.id} — ${job.cron} (${job.recurring ? "recurring" : "one-shot"}) [session-only]: ${job.prompt}`,
	);
	if (wakeup) {
		const prompt = wakeup.prompt.length > 60 ? `${wakeup.prompt.slice(0, 57)}...` : wakeup.prompt;
		lines.push(
			`${wakeup.id} — wakeup at ${new Date(wakeup.fireAt).toLocaleString()} (one-shot) [session-only]: ${prompt}`,
		);
	}
	return lines.length > 0 ? lines.join("\n") : "No active cron jobs or loop wakeups.";
}

const cronDeleteSchema = Type.Object({ id: Type.String({ description: "Id of the job or loop wakeup to cancel." }) });

/** `cron_delete`: cancel a job or the pending wakeup. */
export function createCronDeleteToolDefinition(host: CronToolHost): ToolDefinition<typeof cronDeleteSchema> {
	return {
		name: CRON_DELETE_TOOL_NAME,
		label: "CronDelete",
		description: "Cancel a cron job or the pending loop wakeup by id.",
		parameters: cronDeleteSchema,
		async execute(_toolCallId, params) {
			if (!host.scheduler.delete(params.id)) throw new Error(`Job ${params.id} not found.`);
			return { content: [{ type: "text", text: `Cancelled job ${params.id}.` }], details: undefined };
		},
	};
}

const loopWakeupSchema = Type.Object({
	delaySeconds: Type.Number({
		description: `Seconds from now, clamped to ${WAKEUP_MIN_SECONDS}-${WAKEUP_MAX_SECONDS}. Use 60-270 only when polling something nothing else reports (a CI run, a remote queue). When a background agent will notify you when it finishes, use 1200-1800 as a fallback in case it never does. Without a specific signal, use 1200 or more.`,
	}),
	prompt: Type.String({
		maxLength: 10_000,
		description:
			"The prompt of the next tick. Start it with /loop to continue the loop, e.g. `/loop check the deploy`.",
	}),
	reason: Type.Optional(Type.String({ description: "Why this delay, in a few words." })),
});

const LOOP_WAKEUP_DESCRIPTION =
	"Schedule the next tick of a self-paced loop (always pass prompt). Call it before ending the turn to keep the loop going; leave it out to end the loop. One-shot and session-only; a new call replaces the pending wakeup, and a chain of wakeups may run for at most 24 hours. When a background agent will notify you when it finishes, keep the wakeup as a long fallback rather than a short poll.";

/** `loop_wakeup`: set the next tick of a self-paced loop. */
export function createLoopWakeupToolDefinition(host: CronToolHost): ToolDefinition<typeof loopWakeupSchema> {
	return {
		name: LOOP_WAKEUP_TOOL_NAME,
		label: "LoopWakeup",
		description: LOOP_WAKEUP_DESCRIPTION,
		parameters: loopWakeupSchema,
		async execute(_toolCallId, params) {
			const reason = params.reason?.trim();
			const scheduled = host.scheduler.scheduleWakeup(params.delaySeconds, params.prompt, reason, Date.now());
			if (scheduled.kind === "error") throw new Error(`Error scheduling loop wakeup: ${scheduled.message}`);
			const at = new Date(scheduled.wakeup.fireAt).toLocaleString();
			const lines = [
				`Scheduled loop wakeup ${scheduled.wakeup.id}.`,
				scheduled.replaced ? `Replaced pending wakeup ${scheduled.replaced}.` : undefined,
				`Scheduled for: ${at} (in ${scheduled.delaySeconds}s).`,
				scheduled.clamped
					? `Requested ${params.delaySeconds}s was clamped to the [${WAKEUP_MIN_SECONDS}, ${WAKEUP_MAX_SECONDS}] s range.`
					: undefined,
				reason ? `Reason: ${reason}.` : undefined,
			];
			return { content: [{ type: "text", text: lines.filter(Boolean).join("\n") }], details: undefined };
		},
	};
}
