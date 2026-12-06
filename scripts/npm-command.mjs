import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

// Node no longer spawns `npm.cmd` without a shell on Windows (EINVAL), so npm runs there as the npm CLI script
// under this Node, found through the npm script that started the caller.
/** The command and arguments that run npm with `args`. */
export function npmCommand(args) {
	if (process.platform !== "win32") return ["npm", args];
	const npmCli = process.env.npm_execpath;
	if (!npmCli) throw new Error("Cannot locate npm on Windows. Run this command through its npm script.");
	if (!existsSync(npmCli)) throw new Error(`Cannot locate the npm CLI: ${npmCli}`);
	return [process.execPath, [npmCli, ...args]];
}

export function execNpmSync(args, options = {}) {
	const [command, commandArgs] = npmCommand(args);
	return execFileSync(command, commandArgs, options);
}
