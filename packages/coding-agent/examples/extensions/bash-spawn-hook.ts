/**
 * Bash Spawn Hook Example
 *
 * Adjusts command, cwd, and env before execution.
 *
 * Usage:
 *   diffra -e ./bash-spawn-hook.ts
 */

import type { ExtensionAPI } from "@diffra-ai/cli";
import { createBashTool } from "@diffra-ai/cli";

export default function (diffra: ExtensionAPI) {
	const cwd = process.cwd();

	const bashTool = createBashTool(cwd, {
		spawnHook: ({ command, cwd, env }) => ({
			command: `source ~/.profile\n${command}`,
			cwd,
			env: { ...env, DIFFRA_SPAWN_HOOK: "1" },
		}),
	});

	diffra.registerTool({
		...bashTool,
		execute: async (id, params, signal, onUpdate, _ctx) => {
			return bashTool.execute(id, params, signal, onUpdate);
		},
	});
}
