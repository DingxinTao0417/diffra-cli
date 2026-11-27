/**
 * Built-in skills as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createBuiltinSkillsExtension()` to their extension factories.
 *
 * It adds the bundled skills (`review`, `batch`, `find-skills`, `grill-me`, `handoff`, `mcp-builder`, and
 * `ui-ux-pro-max`) to the session's skills, so the model can use them, with `/review`, `/batch`, `/grill-me`, and
 * `/handoff` as shortcuts for their `/skill:` commands. `grill-me` and `handoff` run only on request. A project or user
 * skill of the same name wins. `/learn` asks the agent to turn a document, URL, or text into a new project skill.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getBundledSkillsDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { learnPrompt } from "./learn.ts";

const SKILL_COMMANDS = [
	{
		name: "review",
		description: "Review code changes: [pr-number|pr-url|file-path] [--effort low|medium|high] [--comment] [--fix]",
	},
	{ name: "batch", description: "Apply one change to many files in parallel: <operation> <file-pattern>" },
	{ name: "grill-me", description: "Interview me about a plan or design until every decision is settled: [topic]" },
	{
		name: "handoff",
		description: "Write a handoff document for another agent to continue: [focus of the next session]",
	},
];

const LEARN_USAGE = `Usage: /learn <path|URL|text> [focus]
Examples:
  /learn docs/release-process.md
  /learn https://example.com/guide/deploy only the rollback steps
  /learn Always run npm run check before committing, and fix every warning`;

/** Create the built-in skills extension. */
export function createBuiltinSkillsExtension(): ExtensionFactory {
	return (diffra) => {
		diffra.on("resources_discover", () => ({ skillPaths: [getBundledSkillsDir()] }));

		for (const { name, description } of SKILL_COMMANDS) {
			diffra.registerCommand(name, {
				description,
				handler: async (args, ctx) => {
					if (!skillLoaded(diffra, name)) {
						return ctx.ui.notify(
							`The ${name} skill is not loaded. Skills are off (--no-skills) or it failed to load.`,
							"error",
						);
					}
					diffra.sendUserMessage(`/skill:${name} ${args}`.trim(), {
						expandPromptTemplates: true,
						...(ctx.isIdle() ? {} : { deliverAs: "followUp" }),
					});
				},
			});
		}

		diffra.registerCommand("learn", {
			description: "Create a reusable skill from a knowledge source (file, URL, conversation, or text)",
			handler: async (args, ctx) => {
				const input = args.trim();
				if (!input) return ctx.ui.notify(LEARN_USAGE, "error");
				diffra.sendUserMessage(
					learnPrompt(input, existingSkills(ctx.cwd)),
					ctx.isIdle() ? undefined : { deliverAs: "followUp" },
				);
			},
		});
	};
}

function skillLoaded(diffra: ExtensionAPI, name: string): boolean {
	return diffra.getCommands().some((command) => command.name === `skill:${name}`);
}

/** Names of the project's skill directories, so a learned skill does not reuse one. */
function existingSkills(cwd: string): string[] {
	const dir = join(cwd, ".diffra", "skills");
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

export default createBuiltinSkillsExtension();
