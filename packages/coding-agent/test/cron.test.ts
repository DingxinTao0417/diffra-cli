import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CronSchedule, cronMatches, nextFireTime, parseCron } from "../src/extensions/cron/cron-expression.ts";
import { intervalToCron, parseLoopArgs } from "../src/extensions/cron/loop-args.ts";
import { autonomousTick, loopFileTick, readLoopFile } from "../src/extensions/cron/loop-texts.ts";
import { CronScheduler, MAX_JOBS } from "../src/extensions/cron/scheduler.ts";

const schedule = (expression: string): CronSchedule => {
	const parsed = parseCron(expression);
	if (parsed.kind === "invalid") throw new Error(parsed.message);
	return parsed.schedule;
};
const local = (...parts: [number, number, number, number, number]) => new Date(...parts).getTime();
const originalTimeZone = process.env.TZ;
// Node re-reads the time zone when TZ is assigned or deleted, so restore it exactly.
const restoreTimeZone = () => {
	if (originalTimeZone === undefined) delete process.env.TZ;
	else process.env.TZ = originalTimeZone;
};
const at = (time: number | undefined) => (time === undefined ? undefined : new Date(time).toString().slice(0, 24));

describe("cron expressions", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		restoreTimeZone();
	});

	it("rejects malformed expressions with a message", () => {
		const message = (expression: string) => {
			const parsed = parseCron(expression);
			return parsed.kind === "invalid" ? parsed.message : "valid";
		};
		expect(message("* * * *")).toBe('Cron expression must have exactly 5 fields, got 4: "* * * *"');
		expect(message("60 * * * *")).toBe('Value "60" out of bounds [0-59]');
		expect(message("* 1-30 * * *")).toBe("Range 1-30 out of bounds [0-23]");
		expect(message("*/0 * * * *")).toBe('Invalid step "*/0"');
		expect(message("1,,2 * * * *")).toBe("Empty field segment");
		expect(message("MON * * * *")).toBe('Invalid value "MON"');
		expect(message("1-x * * * *")).toBe('Invalid range "1-x"');
		expect(message("5/15 1-5/2 * * 0,7")).toBe("valid");
	});

	it("matches either day field when both are restricted, both when one starts with *", () => {
		const either = schedule("0 0 1 * 1");
		expect(cronMatches(either, new Date(2026, 5, 1, 0, 0))).toBe(true); // Monday 1 June
		expect(cronMatches(either, new Date(2026, 5, 8, 0, 0))).toBe(true); // a Monday
		expect(cronMatches(either, new Date(2026, 5, 9, 0, 0))).toBe(false);
		const mondays = schedule("0 0 * * 1");
		expect(cronMatches(mondays, new Date(2026, 5, 1, 0, 0))).toBe(true);
		expect(cronMatches(mondays, new Date(2026, 5, 2, 0, 0))).toBe(false);
		expect(cronMatches(schedule("0 0 * * 7"), new Date(2026, 5, 7, 0, 0))).toBe(true); // 7 is Sunday
	});

	it("finds the next matching minute after the current one, or none within four years", () => {
		expect(at(nextFireTime(schedule("*/15 * * * *"), local(2026, 0, 5, 10, 7)))).toBe(at(local(2026, 0, 5, 10, 15)));
		expect(at(nextFireTime(schedule("* * * * *"), local(2026, 0, 5, 10, 7) + 30_000))).toBe(
			at(local(2026, 0, 5, 10, 8)),
		);
		expect(at(nextFireTime(schedule("0 0 29 2 *"), local(2026, 0, 1, 0, 0)))).toBe(at(local(2028, 1, 29, 0, 0)));
		expect(nextFireTime(schedule("0 0 30 2 *"), local(2026, 0, 1, 0, 0))).toBeUndefined();
	});

	it("skips a wall time that DST skips and can fire twice in a repeated hour", () => {
		vi.stubEnv("TZ", "America/New_York");
		// 2026-03-08: 02:00 jumps to 03:00, so 02:30 does not exist that day.
		expect(at(nextFireTime(schedule("30 2 * * *"), local(2026, 2, 7, 3, 0)))).toBe("Mon Mar 09 2026 02:30:00");
		// 2026-11-01: 01:00 to 01:59 happens twice.
		const first = nextFireTime(schedule("30 1 * * *"), local(2026, 9, 31, 12, 0));
		const second = nextFireTime(schedule("30 1 * * *"), first ?? 0);
		expect(at(first)).toBe("Sun Nov 01 2026 01:30:00");
		expect(at(second)).toBe("Sun Nov 01 2026 01:30:00");
		expect((second ?? 0) - (first ?? 0)).toBe(3_600_000);
	});
});

describe("scheduler", () => {
	let now: number;
	beforeEach(() => {
		now = local(2026, 0, 5, 10, 7);
	});

	it("validates jobs and caps them at 50", () => {
		const scheduler = new CronScheduler();
		expect(scheduler.create({ cron: "* * * * *", prompt: " ", recurring: true }, now, 0)).toEqual({
			kind: "error",
			message: 'Parameter "prompt" must be a non-empty string.',
		});
		expect(scheduler.create({ cron: "0 0 30 2 *", prompt: "x", recurring: true }, now, 0)).toEqual({
			kind: "error",
			message: 'No matching fire time found within 4 years for: "0 0 30 2 *"',
		});
		for (let index = 0; index < MAX_JOBS; index++) {
			expect(scheduler.create({ cron: "* * * * *", prompt: "x", recurring: true }, now, 0).kind).toBe("created");
		}
		expect(scheduler.create({ cron: "* * * * *", prompt: "x", recurring: true }, now, 0)).toEqual({
			kind: "error",
			message: "Maximum number of cron jobs (50) reached. Delete some jobs first.",
		});
		expect(scheduler.jobList()[0].id).toMatch(/^[a-z0-9]{8}$/);
	});

	it("fires a recurring job once per slot, late by its jitter, and never in its creation minute", () => {
		const scheduler = new CronScheduler();
		const created = scheduler.create({ cron: "*/5 * * * *", prompt: "check", recurring: true }, now, 0);
		if (created.kind !== "created") throw new Error("not created");
		const { job } = created;
		expect(job.jitterMs).toBeGreaterThanOrEqual(0);
		expect(job.jitterMs).toBeLessThan(30_000); // 10% of 5 minutes
		expect(scheduler.due(now + 1000)).toEqual([]);
		const slot = local(2026, 0, 5, 10, 10);
		expect(scheduler.due(slot + job.jitterMs)).toEqual([{ kind: "cron", id: job.id, prompt: "check" }]);
		expect(scheduler.due(slot + job.jitterMs + 1000)).toEqual([]);
		// After a long gap the job fires once, not once per missed slot.
		expect(scheduler.due(local(2026, 0, 5, 12, 0) + job.jitterMs)).toHaveLength(1);
		expect(scheduler.jobList()).toHaveLength(1);
	});

	it("deletes one-shots after they fire and expires recurring jobs after a last fire", () => {
		const scheduler = new CronScheduler();
		scheduler.create({ cron: "12 10 5 1 *", prompt: "once", recurring: false }, now, 0);
		scheduler.create({ cron: "* * * * *", prompt: "every minute", recurring: true }, now, 180_000);
		expect(scheduler.due(local(2026, 0, 5, 10, 8) + 10_000).map((fire) => fire.prompt)).toEqual(["every minute"]);
		const later = scheduler.due(local(2026, 0, 5, 10, 12) + 10_000).map((fire) => fire.prompt);
		expect(later).toEqual(["once", "every minute"]);
		expect(scheduler.jobList()).toEqual([]);
	});

	it("clamps wakeups to 60-3600 seconds, replaces a pending one, and limits a chain to 24 hours", () => {
		const scheduler = new CronScheduler();
		const first = scheduler.scheduleWakeup(5, "/loop check", undefined, now);
		expect(first).toMatchObject({ kind: "scheduled", delaySeconds: 60, clamped: true });
		const second = scheduler.scheduleWakeup(Number.NaN, "/loop check", "fallback", now);
		expect(second).toMatchObject({ kind: "scheduled", delaySeconds: 1200, clamped: true });
		if (first.kind !== "scheduled" || second.kind !== "scheduled") throw new Error("not scheduled");
		expect(second.replaced).toBe(first.wakeup.id);
		expect(scheduler.due(now + 1_199_000)).toEqual([]);
		expect(scheduler.due(now + 1_200_000)).toEqual([{ kind: "wakeup", id: second.wakeup.id, prompt: "/loop check" }]);
		expect(scheduler.scheduleWakeup(3600, "/loop check", undefined, now + 23.5 * 3_600_000)).toMatchObject({
			kind: "error",
			message:
				"Loop wakeup chain exceeded the 24h session limit. Omit loop_wakeup to end this loop, or start a new session.",
		});
		expect(scheduler.pendingWakeup()).toBeUndefined();
		expect(scheduler.scheduleWakeup(60, "", undefined, now)).toEqual({
			kind: "error",
			message: "Loop wakeup prompt must not be empty.",
		});
	});
});

describe("/loop arguments", () => {
	it("reads list, clear, a leading interval, a trailing every-clause, or a prompt", () => {
		expect(parseLoopArgs("list")).toEqual({ kind: "list" });
		expect(parseLoopArgs(" clear ")).toEqual({ kind: "clear" });
		expect(parseLoopArgs("")).toEqual({ kind: "self-paced", prompt: "" });
		expect(parseLoopArgs("5m /babysit-prs")).toEqual({ kind: "fixed", count: 5, unit: "m", prompt: "/babysit-prs" });
		expect(parseLoopArgs("5m")).toEqual({ kind: "fixed", count: 5, unit: "m", prompt: "" });
		expect(parseLoopArgs("check the deploy every 20m")).toEqual({
			kind: "fixed",
			count: 20,
			unit: "m",
			prompt: "check the deploy",
		});
		expect(parseLoopArgs("run tests every 5 minutes")).toEqual({
			kind: "fixed",
			count: 5,
			unit: "m",
			prompt: "run tests",
		});
		expect(parseLoopArgs("check every PR")).toEqual({ kind: "self-paced", prompt: "check every PR" });
		expect(parseLoopArgs("check the deploy")).toEqual({ kind: "self-paced", prompt: "check the deploy" });
	});

	it("turns intervals into even cron schedules and says when it rounded", () => {
		expect(intervalToCron(5, "m")).toEqual({ kind: "valid", cron: "*/5 * * * *", every: "every 5 minutes" });
		expect(intervalToCron(90, "s")).toMatchObject({
			cron: "*/2 * * * *",
			note: expect.stringContaining("Rounded 90s to 2m"),
		});
		expect(intervalToCron(7, "m")).toMatchObject({
			cron: "*/6 * * * *",
			note: expect.stringContaining("Rounded 7m to 6m"),
		});
		expect(intervalToCron(90, "m")).toMatchObject({
			cron: "0 */2 * * *",
			note: expect.stringContaining("Rounded 90m to 2h"),
		});
		expect(intervalToCron(2, "h")).toEqual({ kind: "valid", cron: "0 */2 * * *", every: "every 2 hours" });
		expect(intervalToCron(1, "d")).toEqual({ kind: "valid", cron: "0 0 * * *", every: "every day" });
		expect(intervalToCron(3, "d")).toMatchObject({
			cron: "0 0 */3 * *",
			note: expect.stringContaining("days 1, 4, 7, … of each month"),
		});
		expect(intervalToCron(31, "d").kind).toBe("invalid");
		expect(intervalToCron(0, "m").kind).toBe("invalid");
	});
});

describe("loop texts", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("gives the autonomous guidance once, then short ticks with the right re-arm rule", () => {
		expect(autonomousTick("cron", true)).toContain("# Autonomous loop\n");
		const tick = autonomousTick("dynamic", false);
		expect(tick).not.toContain("# Autonomous loop\n");
		expect(tick).toContain(
			"call loop_wakeup again at the end of this turn with prompt set to exactly `<<autonomous-loop-dynamic>>`",
		);
		expect(autonomousTick("cron", false)).toContain("do not call loop_wakeup in this tick");
	});

	it("reads the project loop.md only in a trusted project and caps it at 25,000 bytes", () => {
		const cwd = mkdtempSync(join(tmpdir(), "diffra-loop-"));
		const agentDir = mkdtempSync(join(tmpdir(), "diffra-loop-agent-"));
		directories.push(cwd, agentDir);
		mkdirSync(join(cwd, ".diffra"));
		writeFileSync(join(cwd, ".diffra", "loop.md"), `${"- task\n".repeat(5000)}`);
		writeFileSync(join(agentDir, "loop.md"), "- home task\n");
		const project = readLoopFile(cwd, agentDir, true);
		expect(project?.truncated).toBe(true);
		expect(Buffer.byteLength(project?.content ?? "")).toBeLessThanOrEqual(25_000);
		expect(project?.content.endsWith("- task")).toBe(true);
		expect(readLoopFile(cwd, agentDir, false)?.content).toBe("- home task\n");
		const file = { path: "loop.md", content: "- a", truncated: false };
		expect(loopFileTick(file, "cron", true)).toContain("- a");
		expect(loopFileTick(file, "cron", false)).toContain("The task list is unchanged");
	});
});
