/**
 * Whether a shell command only reads: plan mode runs read-only commands, blocks state-modifying ones,
 * and asks about the rest; auto mode skips its classifier for read-only commands.
 */

/** `unknown` is a command this heuristic cannot vouch for either way. */
export type ShellCommandSafety = "read-only" | "state-modifying" | "unknown";

const READ_ONLY_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"ls",
	"dir",
	"tree",
	"pwd",
	"echo",
	"printf",
	"wc",
	"uniq",
	"diff",
	"cmp",
	"file",
	"stat",
	"du",
	"df",
	"which",
	"where",
	"whereis",
	"type",
	"date",
	"whoami",
	"id",
	"uname",
	"hostname",
	"printenv",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"cut",
	"tr",
	"nl",
	"column",
	"jq",
	"true",
	"false",
	"test",
	"sha256sum",
	"sha1sum",
	"md5sum",
	"get-content",
	"get-childitem",
	"get-location",
	"select-string",
]);

const STATE_MODIFYING_COMMANDS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"mkdir",
	"touch",
	"chmod",
	"chown",
	"chgrp",
	"ln",
	"tee",
	"truncate",
	"dd",
	"shred",
	"kill",
	"pkill",
	"killall",
	"sudo",
	"su",
	"doas",
	"reboot",
	"shutdown",
	"mkfs",
	"fdisk",
	"crontab",
	"vi",
	"vim",
	"nvim",
	"nano",
	"emacs",
	"code",
	"remove-item",
	"move-item",
	"copy-item",
	"new-item",
	"set-content",
	"add-content",
	"out-file",
]);

/** Read-only `git` subcommands; others change the repository or talk to a remote. */
const READ_ONLY_GIT = new Set([
	"status",
	"log",
	"diff",
	"show",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"blame",
	"describe",
	"shortlog",
	"grep",
	"cat-file",
	"merge-base",
	"rev-list",
	"whatchanged",
]);

const PACKAGE_MANAGERS = new Set([
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"pip",
	"pip3",
	"cargo",
	"go",
	"gem",
	"brew",
	"apt",
	"apt-get",
]);
const READ_ONLY_PACKAGE_COMMANDS = new Set([
	"ls",
	"list",
	"view",
	"info",
	"show",
	"outdated",
	"why",
	"search",
	"--version",
	"-v",
]);

/** Classify `command`: state-modifying if any part writes, read-only if every part only reads. */
export function classifyShellCommand(command: string): ShellCommandSafety {
	const trimmed = command.trim();
	if (!trimmed) return "unknown";
	// Command and process substitution can run anything.
	if (/\$\(|`|<\(|>\(/.test(trimmed)) return "unknown";
	if (hasWriteRedirection(trimmed)) return "state-modifying";
	const results = splitCommands(trimmed).map(classifySimpleCommand);
	if (results.includes("state-modifying")) return "state-modifying";
	return results.every((result) => result === "read-only") ? "read-only" : "unknown";
}

/** The first word of each command in a pipeline or list, as remembered "always allow" roots. */
export function commandRoots(command: string): string[] {
	return [
		...new Set(
			splitCommands(command.trim())
				.map((part) => words(part)[0])
				.filter((word) => word !== undefined),
		),
	];
}

/** `>` or `>>` to anything but /dev/null or another descriptor. */
function hasWriteRedirection(command: string): boolean {
	const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
	for (const match of unquoted.matchAll(/(\d*|&)>>?\s*(\S+)/g)) {
		const target = match[2];
		if (target.startsWith("&") || target === "/dev/null" || target.toLowerCase() === "nul" || target === "$null")
			continue;
		return true;
	}
	return false;
}

function splitCommands(command: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (quote) {
			if (char === quote) quote = undefined;
			current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === ";" || char === "\n" || char === "|" || (char === "&" && command[index + 1] === "&")) {
			if (current.trim()) parts.push(current.trim());
			current = "";
			if ((char === "|" || char === "&") && command[index + 1] === char) index++;
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function words(command: string): string[] {
	const all = command.match(/'[^']*'|"(?:[^"\\]|\\.)*"|\S+/g) ?? [];
	// Leading environment assignments (`FOO=1 cmd`) do not name the command.
	const start = all.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
	return start === -1 ? [] : all.slice(start).map((word) => word.replace(/^['"]|['"]$/g, ""));
}

function classifySimpleCommand(command: string): ShellCommandSafety {
	const [first, ...args] = words(command);
	if (first === undefined) return "unknown";
	const name = first.replace(/^.*[\\/]/, "").toLowerCase();
	if (STATE_MODIFYING_COMMANDS.has(name)) return "state-modifying";
	if (name === "sed")
		return args.some((arg) => /^-[a-z]*i/.test(arg) || arg === "--in-place") ? "state-modifying" : "read-only";
	if (name === "find") {
		return args.some((arg) =>
			["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"].includes(arg),
		)
			? "state-modifying"
			: "read-only";
	}
	if (name === "sort")
		return args.some((arg) => arg === "-o" || arg.startsWith("--output")) ? "state-modifying" : "read-only";
	if (name === "git") return classifyGit(args);
	if (PACKAGE_MANAGERS.has(name)) {
		const sub = args.find((arg) => !arg.startsWith("-") || arg === "--version" || arg === "-v");
		return sub !== undefined && READ_ONLY_PACKAGE_COMMANDS.has(sub) ? "read-only" : "unknown";
	}
	if (READ_ONLY_COMMANDS.has(name)) return "read-only";
	if (args.length === 1 && (args[0] === "--version" || args[0] === "--help")) return "read-only";
	return "unknown";
}

function classifyGit(args: string[]): ShellCommandSafety {
	const sub = args.find((arg) => !arg.startsWith("-"));
	if (sub === undefined) return "read-only";
	if (READ_ONLY_GIT.has(sub)) return "read-only";
	const rest = args.slice(args.indexOf(sub) + 1);
	if (sub === "branch" || sub === "tag") {
		// Listing only: no names to create and no delete, move, or force flags.
		return rest.every((arg) => ["-a", "-r", "-l", "--list", "-v", "-vv", "--all", "--remotes"].includes(arg))
			? "read-only"
			: "state-modifying";
	}
	if (sub === "remote")
		return rest.length === 0 || (rest.length === 1 && rest[0] === "-v") ? "read-only" : "state-modifying";
	if (sub === "stash") return rest[0] === "list" || rest[0] === "show" ? "read-only" : "state-modifying";
	if (sub === "config")
		return rest.some((arg) => arg === "--get" || arg === "--list" || arg === "-l") ? "read-only" : "unknown";
	return "state-modifying";
}
