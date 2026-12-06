import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

// Node no longer spawns `npm.cmd` without a shell on Windows (EINVAL), so npm runs there as the npm CLI script
// under this Node: the one of the npm script that started the caller, or else the npm installed with Node, so the
// scripts also run straight from `node`.
/** The command and arguments that run npm with `args`. */
export function npmCommand(args) {
	if (process.platform !== "win32") return ["npm", args];
	const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (!existsSync(npmCli)) {
		throw new Error(`Cannot locate the npm CLI at ${npmCli}. Run this command through its npm script.`);
	}
	return [process.execPath, [npmCli, ...args]];
}

export function execNpmSync(args, options = {}) {
	const [command, commandArgs] = npmCommand(args);
	return execFileSync(command, commandArgs, options);
}
