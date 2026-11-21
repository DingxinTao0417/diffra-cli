/**
 * Five-field cron expressions in local time: parsing, matching a minute, and finding the next
 * matching minute. Daylight saving time follows the local clock: a wall time skipped by a
 * spring-forward change never matches that day, and one repeated by a fall-back change can match twice.
 */

/** A parsed expression: the allowed values of each field. */
export type CronSchedule = {
	minutes: ReadonlySet<number>;
	hours: ReadonlySet<number>;
	daysOfMonth: ReadonlySet<number>;
	months: ReadonlySet<number>;
	/** 0 is Sunday; 7 is read as 0. */
	daysOfWeek: ReadonlySet<number>;
	/** Day of month or day of week starts with `*`: both must match. Otherwise either may. */
	daysRestrictBoth: boolean;
};

export type CronParse = { kind: "valid"; schedule: CronSchedule } | { kind: "invalid"; message: string };

const FIELDS = [
	{ min: 0, max: 59 },
	{ min: 0, max: 23 },
	{ min: 1, max: 31 },
	{ min: 1, max: 12 },
	{ min: 0, max: 7 },
];

/** How far ahead `nextFireTime` looks: an expression like `0 0 30 2 *` never matches. */
const SEARCH_LIMIT_MS = 4 * 366 * 86_400_000;

/** Parse `minute hour day-of-month month day-of-week`: `*`, `n`, `a-b`, `*\/n`, `a-b/n`, `n/n`, and lists. */
export function parseCron(expression: string): CronParse {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) {
		return {
			kind: "invalid",
			message: `Cron expression must have exactly 5 fields, got ${parts.length}: "${expression}"`,
		};
	}
	const sets: Set<number>[] = [];
	for (let index = 0; index < 5; index++) {
		const field = parseField(parts[index], FIELDS[index].min, FIELDS[index].max);
		if (typeof field === "string") return { kind: "invalid", message: field };
		sets.push(field);
	}
	const daysOfWeek = new Set([...sets[4]].map((day) => day % 7));
	return {
		kind: "valid",
		schedule: {
			minutes: sets[0],
			hours: sets[1],
			daysOfMonth: sets[2],
			months: sets[3],
			daysOfWeek,
			daysRestrictBoth: parts[2].startsWith("*") || parts[4].startsWith("*"),
		},
	};
}

/** The values of one field, or an error message. */
function parseField(text: string, min: number, max: number): Set<number> | string {
	const values = new Set<number>();
	for (const segment of text.split(",")) {
		if (segment === "") return "Empty field segment";
		const [range, step, extra] = segment.split("/");
		if (extra !== undefined || (step !== undefined && !/^\d+$/.test(step)) || step === "0") {
			return `Invalid step "${segment}"`;
		}
		const every = step === undefined ? 1 : Number(step);
		let low: number;
		let high: number;
		if (range === "*") {
			low = min;
			high = max;
		} else if (range.includes("-")) {
			const bounds = range.split("-");
			if (bounds.length !== 2 || !bounds.every((bound) => /^\d+$/.test(bound))) return `Invalid range "${range}"`;
			[low, high] = bounds.map(Number);
			if (low < min || high > max || low > high) return `Range ${low}-${high} out of bounds [${min}-${max}]`;
		} else {
			if (!/^\d+$/.test(range)) return `Invalid value "${range}"`;
			low = Number(range);
			if (low < min || low > max) return `Value "${low}" out of bounds [${min}-${max}]`;
			high = step === undefined ? low : max;
		}
		for (let value = low; value <= high; value += every) values.add(value);
	}
	return values;
}

/** Whether the local minute of `date` matches. */
export function cronMatches(schedule: CronSchedule, date: Date): boolean {
	return (
		schedule.minutes.has(date.getMinutes()) &&
		schedule.hours.has(date.getHours()) &&
		schedule.months.has(date.getMonth() + 1) &&
		dayMatches(schedule, date)
	);
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
	const dayOfMonth = schedule.daysOfMonth.has(date.getDate());
	const dayOfWeek = schedule.daysOfWeek.has(date.getDay());
	return schedule.daysRestrictBoth ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek;
}

/** The first matching minute after the minute of `after`, as epoch ms; undefined within four years. */
export function nextFireTime(schedule: CronSchedule, after: number): number | undefined {
	// Walk epoch minutes, read through the local clock, so DST changes neither loop nor skip backwards.
	let time = Math.floor(after / 60_000) * 60_000 + 60_000;
	const limit = after + SEARCH_LIMIT_MS;
	while (time <= limit) {
		const date = new Date(time);
		if (!schedule.months.has(date.getMonth() + 1)) {
			time = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
		} else if (!dayMatches(schedule, date)) {
			time = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
		} else if (!schedule.hours.has(date.getHours())) {
			time += (60 - date.getMinutes()) * 60_000;
		} else if (!schedule.minutes.has(date.getMinutes())) {
			time += 60_000;
		} else {
			return time;
		}
	}
	return undefined;
}
