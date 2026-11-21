/**
 * Hook definitions from the `hooks` setting: for each lifecycle event, matcher groups of command, HTTP,
 * or prompt hooks. Settings files are not validated, so entries are checked here and bad ones skipped
 * with a warning.
 */

/** Events diffra runs hooks for. */
export const HOOK_EVENTS = [
	"PreToolUse",
	"PostToolUse",
	"PostToolUseFailure",
	"UserPromptSubmit",
	"SessionStart",
	"SessionEnd",
	"Stop",
	"StopFailure",
	"SubagentStart",
	"SubagentStop",
	"PreCompact",
	"PostCompact",
	"FileChanged",
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

/** Qwen Code events diffra does not run hooks for; configuring them warns instead of failing. */
const UNSUPPORTED_EVENTS = new Set([
	"PostToolBatch",
	"UserPromptExpansion",
	"SessionDelete",
	"MessageDisplay",
	"Notification",
	"PermissionRequest",
	"PermissionDenied",
	"TodoCreated",
	"TodoCompleted",
	"InstructionsLoaded",
]);

interface HookCommon {
	name?: string;
	description?: string;
	statusMessage?: string;
	timeoutMs: number;
}

export type HookConfig =
	| (HookCommon & {
			type: "command";
			command: string;
			shell?: "bash" | "powershell";
			env?: Record<string, string>;
			async: boolean;
	  })
	| (HookCommon & {
			type: "http";
			url: string;
			headers?: Record<string, string>;
			allowedEnvVars: string[];
			once: boolean;
	  })
	| (HookCommon & { type: "prompt"; prompt: string; model?: string });

/** A matcher group: hooks that run for an event when the matcher matches. */
export interface HookGroup {
	matcher?: string;
	sequential: boolean;
	hooks: HookConfig[];
}

export type HookTable = Partial<Record<HookEventName, HookGroup[]>>;

const DEFAULT_TIMEOUT_SECONDS = { command: 60, http: 600, prompt: 30 } as const;

/** Read the `hooks` setting (a trust boundary: unvalidated settings JSON). Returns the table and warnings. */
export function parseHooksSetting(value: unknown): { table: HookTable; warnings: string[] } {
	const warnings: string[] = [];
	const table: HookTable = {};
	if (value === undefined) return { table, warnings };
	if (!isRecord(value)) return { table, warnings: ['The "hooks" setting must be an object of event names.'] };
	for (const [event, groups] of Object.entries(value)) {
		if (!isHookEvent(event)) {
			warnings.push(
				UNSUPPORTED_EVENTS.has(event)
					? `Hook event "${event}" is not supported by diffra; its hooks are ignored.`
					: `Invalid hook event name: ${event}`,
			);
			continue;
		}
		if (!Array.isArray(groups)) {
			warnings.push(`Hooks for ${event} must be an array of matcher groups.`);
			continue;
		}
		const parsed: HookGroup[] = [];
		const seen = new Set<string>();
		for (const group of groups) {
			if (!isRecord(group) || !Array.isArray(group.hooks)) {
				warnings.push(`A ${event} hook group without a "hooks" array was skipped.`);
				continue;
			}
			const hooks: HookConfig[] = [];
			for (const entry of group.hooks) {
				const hook = parseHook(entry, event, warnings);
				if (!hook) continue;
				// The same hook from user and project settings, or listed twice, runs once.
				const key = `${typeof group.matcher === "string" ? group.matcher : ""}|${hookKey(hook)}`;
				if (seen.has(key)) continue;
				seen.add(key);
				hooks.push(hook);
			}
			if (hooks.length === 0) continue;
			parsed.push({
				...(typeof group.matcher === "string" ? { matcher: group.matcher } : {}),
				sequential: group.sequential === true,
				hooks,
			});
		}
		if (parsed.length > 0) table[event] = parsed;
	}
	return { table, warnings };
}

/** The identity of a hook for de-duplication: its name with its command, URL, or prompt. */
export function hookKey(hook: HookConfig): string {
	const target = hook.type === "command" ? hook.command : hook.type === "http" ? hook.url : hook.prompt;
	return hook.name ? `${hook.name}:${target}` : target;
}

function parseHook(entry: unknown, event: string, warnings: string[]): HookConfig | undefined {
	if (!isRecord(entry)) {
		warnings.push(`A ${event} hook that is not an object was skipped.`);
		return undefined;
	}
	const common = {
		...(typeof entry.name === "string" ? { name: entry.name } : {}),
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		...(typeof entry.statusMessage === "string" ? { statusMessage: entry.statusMessage } : {}),
	};
	switch (entry.type) {
		case "command":
			if (typeof entry.command !== "string" || !entry.command.trim()) break;
			return {
				...common,
				type: "command",
				command: entry.command,
				timeoutMs: commandTimeoutMs(entry.timeout, warnings),
				async: entry.async === true,
				...(entry.shell === "bash" || entry.shell === "powershell" ? { shell: entry.shell } : {}),
				...(isRecord(entry.env) ? { env: stringRecord(entry.env) } : {}),
			};
		case "http":
			if (typeof entry.url !== "string" || !entry.url.trim()) break;
			return {
				...common,
				type: "http",
				url: entry.url,
				timeoutMs: secondsToMs(entry.timeout, DEFAULT_TIMEOUT_SECONDS.http),
				...(isRecord(entry.headers) ? { headers: stringRecord(entry.headers) } : {}),
				allowedEnvVars: Array.isArray(entry.allowedEnvVars)
					? entry.allowedEnvVars.filter((name): name is string => typeof name === "string")
					: [],
				once: entry.once === true,
			};
		case "prompt":
			if (typeof entry.prompt !== "string" || !entry.prompt.trim()) break;
			return {
				...common,
				type: "prompt",
				prompt: entry.prompt,
				timeoutMs: secondsToMs(entry.timeout, DEFAULT_TIMEOUT_SECONDS.prompt),
				...(typeof entry.model === "string" ? { model: entry.model } : {}),
			};
		default:
			warnings.push(`A ${event} hook with unknown type "${String(entry.type)}" was skipped.`);
			return undefined;
	}
	warnings.push(
		`A ${event} ${String(entry.type)} hook without its ${entry.type === "http" ? "url" : entry.type} was skipped.`,
	);
	return undefined;
}

/** Command timeouts are seconds; values of 1000 or more are read as the older milliseconds. */
function commandTimeoutMs(value: unknown, warnings: string[]): number {
	const number = typeof value === "string" && value.trim() ? Number(value) : value;
	if (number === undefined) return DEFAULT_TIMEOUT_SECONDS.command * 1000;
	if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) {
		warnings.push(`Invalid hook timeout ${JSON.stringify(value)}; using ${DEFAULT_TIMEOUT_SECONDS.command} seconds.`);
		return DEFAULT_TIMEOUT_SECONDS.command * 1000;
	}
	return number >= 1000 ? number : number * 1000;
}

function secondsToMs(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : fallback * 1000;
}

function isHookEvent(value: string): value is HookEventName {
	return (HOOK_EVENTS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
}
