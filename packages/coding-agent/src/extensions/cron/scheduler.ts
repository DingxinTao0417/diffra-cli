/**
 * Session-only scheduled prompts: cron jobs (recurring or one-shot) and the single pending loop
 * wakeup of a self-paced loop. `due()` hands out what should fire now; nothing is written to disk.
 */

import { randomBytes } from "node:crypto";
import { type CronSchedule, nextFireTime, parseCron } from "./cron-expression.ts";

/** A cron job. Times are epoch ms. */
export type CronJob = {
	id: string;
	cron: string;
	schedule: CronSchedule;
	prompt: string;
	recurring: boolean;
	createdAt: number;
	/** Recurring jobs fire once more at or after this time, then are deleted. */
	expiresAt: number;
	/** The slot the job fires for next; it fires at `nextFireAt + jitterMs`. */
	nextFireAt: number;
	jitterMs: number;
};

/** The pending wakeup of a self-paced loop. */
export type LoopWakeup = { id: string; prompt: string; reason?: string; fireAt: number; createdAt: number };

/** A prompt to deliver now. */
export type DueFire = { kind: "cron"; id: string; prompt: string } | { kind: "wakeup"; id: string; prompt: string };

export const MAX_JOBS = 50;
export const WAKEUP_MIN_SECONDS = 60;
export const WAKEUP_MAX_SECONDS = 3600;
const WAKEUP_DEFAULT_SECONDS = 1200;
const WAKEUP_CHAIN_MAX_MS = 24 * 3_600_000;
const MAX_RECURRING_JITTER_MS = 15 * 60_000;
const MAX_ONE_SHOT_EARLY_MS = 90_000;

/** Jobs and the pending wakeup of one session. */
export class CronScheduler {
	private readonly jobs = new Map<string, CronJob>();
	private wakeup: LoopWakeup | undefined;
	private wakeupChainStart: number | undefined;

	/** Create a job; `maxAgeMs` 0 means recurring jobs never expire. */
	create(
		input: { cron: string; prompt: string; recurring: boolean },
		now: number,
		maxAgeMs: number,
	): { kind: "created"; job: CronJob } | { kind: "error"; message: string } {
		if (input.prompt.trim() === "")
			return { kind: "error", message: 'Parameter "prompt" must be a non-empty string.' };
		const parsed = parseCron(input.cron);
		if (parsed.kind === "invalid") return { kind: "error", message: parsed.message };
		// The next slot after the current minute: a job never fires in the minute it was created.
		const first = nextFireTime(parsed.schedule, now);
		if (first === undefined) {
			return { kind: "error", message: `No matching fire time found within 4 years for: "${input.cron}"` };
		}
		if (this.jobs.size >= MAX_JOBS) {
			return {
				kind: "error",
				message: `Maximum number of cron jobs (${MAX_JOBS}) reached. Delete some jobs first.`,
			};
		}
		const id = newId();
		const job: CronJob = {
			id,
			cron: input.cron.trim(),
			schedule: parsed.schedule,
			prompt: input.prompt,
			recurring: input.recurring,
			createdAt: now,
			expiresAt: input.recurring && maxAgeMs > 0 ? now + maxAgeMs : Number.POSITIVE_INFINITY,
			nextFireAt: first,
			jitterMs: jitter(id, parsed.schedule, first, input.recurring),
		};
		this.jobs.set(id, job);
		return { kind: "created", job };
	}

	/** Delete a job or the pending wakeup by id. */
	delete(id: string): boolean {
		if (this.wakeup?.id === id) {
			this.wakeup = undefined;
			return true;
		}
		return this.jobs.delete(id);
	}

	/** Delete every job and the pending wakeup; how many there were. */
	clear(): number {
		const count = this.jobs.size + (this.wakeup ? 1 : 0);
		this.jobs.clear();
		this.wakeup = undefined;
		return count;
	}

	jobList(): CronJob[] {
		return [...this.jobs.values()];
	}

	pendingWakeup(): LoopWakeup | undefined {
		return this.wakeup;
	}

	/** Schedule the loop's next wakeup, replacing a pending one. A chain may run for 24 hours. */
	scheduleWakeup(
		delaySeconds: number,
		prompt: string,
		reason: string | undefined,
		now: number,
	):
		| { kind: "scheduled"; wakeup: LoopWakeup; delaySeconds: number; clamped: boolean; replaced?: string }
		| { kind: "error"; message: string } {
		if (prompt.trim() === "") return { kind: "error", message: "Loop wakeup prompt must not be empty." };
		const rounded = Math.round(delaySeconds);
		const seconds = Number.isFinite(delaySeconds)
			? Math.min(WAKEUP_MAX_SECONDS, Math.max(WAKEUP_MIN_SECONDS, rounded))
			: WAKEUP_DEFAULT_SECONDS;
		const replaced = this.wakeup?.id;
		this.wakeupChainStart ??= now;
		// A refused re-arm leaves nothing behind, so a stale wakeup cannot outlive the limit.
		this.wakeup = undefined;
		const fireAt = now + seconds * 1000;
		if (fireAt > this.wakeupChainStart + WAKEUP_CHAIN_MAX_MS) {
			return {
				kind: "error",
				message:
					"Loop wakeup chain exceeded the 24h session limit. Omit loop_wakeup to end this loop, or start a new session.",
			};
		}
		this.wakeup = { id: newId(), prompt, ...(reason ? { reason } : {}), fireAt, createdAt: now };
		return {
			kind: "scheduled",
			wakeup: this.wakeup,
			delaySeconds: seconds,
			clamped: seconds !== rounded,
			...(replaced ? { replaced } : {}),
		};
	}

	cancelWakeup(): void {
		this.wakeup = undefined;
	}

	/** What fires at `now`. A slot fires once however late; one-shots and expired jobs are deleted after it. */
	due(now: number): DueFire[] {
		const fires: DueFire[] = [];
		for (const job of this.jobs.values()) {
			if (now < job.nextFireAt + job.jitterMs) continue;
			fires.push({ kind: "cron", id: job.id, prompt: job.prompt });
			const next = job.recurring && now < job.expiresAt ? nextFireTime(job.schedule, now) : undefined;
			if (next === undefined) this.jobs.delete(job.id);
			else job.nextFireAt = next;
		}
		if (this.wakeup && now >= this.wakeup.fireAt) {
			fires.push({ kind: "wakeup", id: this.wakeup.id, prompt: this.wakeup.prompt });
			this.wakeup = undefined;
		}
		return fires;
	}
}

/** Eight characters of `[a-z0-9]`. */
function newId(): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	return [...randomBytes(8)].map((byte) => alphabet[byte % alphabet.length]).join("");
}

/**
 * A fixed offset per job, so jobs with the same schedule do not all fire in the same second:
 * recurring jobs fire up to 10% of their period late (at most 15 minutes); one-shots on :00 or
 * :30 fire up to 90 seconds early.
 */
function jitter(id: string, schedule: CronSchedule, first: number, recurring: boolean): number {
	let hash = 0;
	for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	if (!recurring) {
		return new Date(first).getMinutes() % 30 === 0 ? -(hash % MAX_ONE_SHOT_EARLY_MS) : 0;
	}
	const second = nextFireTime(schedule, first);
	const period = second === undefined ? 0 : second - first;
	const span = Math.min(period * 0.1, MAX_RECURRING_JITTER_MS);
	return span >= 1 ? hash % Math.floor(span) : 0;
}
