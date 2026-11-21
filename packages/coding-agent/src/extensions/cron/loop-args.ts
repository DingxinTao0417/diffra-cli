/**
 * `/loop` arguments: `list`, `clear`, a leading interval (`5m check the build`), a trailing every-clause
 * (`check the build every 5 minutes`), or a prompt alone. Intervals become cron expressions that
 * repeat evenly, rounded to the nearest such interval when needed.
 */

export type IntervalUnit = "s" | "m" | "h" | "d";

/** A parsed `/loop` request. An empty prompt asks for an autonomous loop. */
export type LoopRequest =
	| { kind: "list" }
	| { kind: "clear" }
	| { kind: "fixed"; count: number; unit: IntervalUnit; prompt: string }
	| { kind: "self-paced"; prompt: string };

/** An interval as cron: the expression, how it reads, and a note when it was rounded or is uneven. */
export type LoopCadence =
	| { kind: "valid"; cron: string; every: string; note?: string }
	| { kind: "invalid"; message: string };

const UNIT_WORDS: Record<string, IntervalUnit> = {
	s: "s",
	sec: "s",
	secs: "s",
	second: "s",
	seconds: "s",
	m: "m",
	min: "m",
	mins: "m",
	minute: "m",
	minutes: "m",
	h: "h",
	hr: "h",
	hrs: "h",
	hour: "h",
	hours: "h",
	d: "d",
	day: "d",
	days: "d",
};

const EVERY_CLAUSE = /\s*\bevery\s+(\d+)\s*([a-z]+)\s*$/i;

/** Parse the arguments of `/loop`. */
export function parseLoopArgs(args: string): LoopRequest {
	const text = args.trim();
	if (text === "list") return { kind: "list" };
	if (text === "clear") return { kind: "clear" };
	const leading = /^(\d+)([smhd])(?:\s+|$)/.exec(text);
	if (leading) {
		return {
			kind: "fixed",
			count: Number(leading[1]),
			unit: leading[2] as IntervalUnit,
			prompt: text.slice(leading[0].length).trim(),
		};
	}
	const every = EVERY_CLAUSE.exec(text);
	const unit = every ? UNIT_WORDS[every[2].toLowerCase()] : undefined;
	if (every && unit)
		return { kind: "fixed", count: Number(every[1]), unit, prompt: text.slice(0, every.index).trim() };
	return { kind: "self-paced", prompt: text };
}

const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];
const MAX_DAY_STEP = 30;

/** The cron expression of an interval. Seconds round up to whole minutes. */
export function intervalToCron(count: number, unit: IntervalUnit): LoopCadence {
	if (count < 1) return { kind: "invalid", message: "The interval must be at least 1." };
	const minutes =
		unit === "s" ? Math.ceil(count / 60) : unit === "m" ? count : unit === "h" ? count * 60 : count * 1440;
	const asked = `${count}${unit}`;
	if (minutes < 60) {
		const step = nearest(MINUTE_STEPS, minutes);
		return cadence(
			`*/${step} * * * *`,
			plural(step, "minute"),
			step === minutes && unit !== "s" ? undefined : rounded(asked, `${step}m`),
		);
	}
	if (minutes < 1440) {
		const hours = minutes / 60;
		const step = hours > 12 ? (hours >= 18 ? 24 : 12) : nearest(HOUR_STEPS, hours);
		if (step === 24) return cadence("0 0 * * *", "day", rounded(asked, "1d"));
		return cadence(
			`0 */${step} * * *`,
			plural(step, "hour"),
			step === hours ? undefined : rounded(asked, `${step}h`),
		);
	}
	const days = Math.round(minutes / 1440);
	if (days > MAX_DAY_STEP) {
		return {
			kind: "invalid",
			message: `An interval of ${days} days cannot be scheduled: day intervals restart each month, so use ${MAX_DAY_STEP} days or less.`,
		};
	}
	if (days === 1) return cadence("0 0 * * *", "day", days * 1440 === minutes ? undefined : rounded(asked, "1d"));
	const uneven = `${days}d runs at midnight on days 1, ${1 + days}, ${1 + 2 * days}, … of each month, so the gap across a month boundary can be shorter.`;
	const note = days * 1440 === minutes ? uneven : `${rounded(asked, `${days}d`)} ${uneven}`;
	return cadence(`0 0 */${days} * *`, `${days} days`, note);
}

function cadence(cron: string, every: string, note: string | undefined): LoopCadence {
	return { kind: "valid", cron, every: `every ${every}`, ...(note ? { note } : {}) };
}

/** The step closest to `value`; on a tie, the longer one. */
function nearest(steps: readonly number[], value: number): number {
	return steps.reduce((best, step) => (Math.abs(step - value) <= Math.abs(best - value) ? step : best));
}

function plural(count: number, unit: string): string {
	return count === 1 ? unit : `${count} ${unit}s`;
}

function rounded(asked: string, used: string): string {
	return `Rounded ${asked} to ${used}: cron repeats evenly only at intervals that divide the hour or day.`;
}
