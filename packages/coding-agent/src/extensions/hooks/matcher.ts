/**
 * Hook matchers: empty, `*`, and `.*` match everything; an exact name matches; `A|B` lists names;
 * anything else is an unanchored regular expression. Tool names also match their Claude Code
 * spellings (`Bash`, `Write`, `Edit`, ...), compared exactly.
 */

const TOOL_ALIASES: Record<string, readonly string[]> = {
	bash: ["Bash", "Shell"],
	powershell: ["PowerShell"],
	read: ["Read", "ReadFile"],
	write: ["Write", "WriteFile"],
	edit: ["Edit", "MultiEdit"],
	grep: ["Grep"],
	find: ["Glob"],
	ls: ["LS"],
	web_fetch: ["WebFetch"],
	web_search: ["WebSearch"],
	agent: ["Agent", "Task"],
	todo_write: ["TodoWrite"],
	exit_plan_mode: ["ExitPlanMode"],
};

/** Whether `matcher` selects `subject`. A missing matcher or an empty subject matches. */
export function matchesHook(
	matcher: string | undefined,
	subject: string | undefined,
	options: { toolNames: boolean },
): boolean {
	if (matcher === undefined || !subject) return true;
	const pattern = matcher.trim();
	if (pattern === "" || pattern === "*" || pattern === ".*") return true;
	const names = options.toolNames ? [subject, ...(TOOL_ALIASES[subject] ?? [])] : [subject];
	if (names.includes(pattern)) return true;
	let expression = pattern;
	if (pattern.includes("|") && !pattern.startsWith("^") && !pattern.startsWith("(")) {
		const entries = splitTopLevel(pattern)
			.map((entry) => entry.trim())
			.filter(Boolean);
		if (entries.some((entry) => entry === "*" || entry === ".*" || names.includes(entry))) return true;
		if (entries.length === 0) return false;
		expression = entries.join("|");
	}
	try {
		return new RegExp(expression).test(subject);
	} catch {
		return false;
	}
}

/** Split on `|` outside brackets, groups, and escapes. */
function splitTopLevel(pattern: string): string[] {
	const parts: string[] = [];
	let current = "";
	let depth = 0;
	let inClass = false;
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === "\\") {
			current += char + (pattern[index + 1] ?? "");
			index++;
			continue;
		}
		if (inClass) {
			if (char === "]") inClass = false;
		} else if (char === "[") {
			inClass = true;
		} else if (char === "(") {
			depth++;
		} else if (char === ")") {
			depth = Math.max(0, depth - 1);
		} else if (char === "|" && depth === 0) {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	parts.push(current);
	return parts;
}
