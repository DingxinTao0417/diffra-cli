/**
 * Background memory agents: the extractor, which saves durable facts from a finished conversation turn,
 * and the dreamer, which consolidates the memory files. They run as subagents whose file tools only
 * reach the memory directories, and the indexes are rebuilt after them.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { AgentTool, ThinkingLevel } from "@diffra-ai/agent-core";
import type { Api, Model } from "@diffra-ai/ai";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { createEditTool, createLsTool, createReadTool, createWriteTool, type Tool } from "../../core/tools/index.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { runSubagent, type SubagentOutcome } from "../agents/runner.ts";
import { INDEX_FILE, type MemoryRoots, rebuildIndex } from "./store.ts";

export interface MemoryAgentResult {
	outcome: SubagentOutcome;
	/** Whether the agent wrote or edited a memory file. */
	touched: boolean;
}

/** Run a memory agent; afterwards apply a dream's deletions and rebuild both indexes. Never rejects. */
export async function runMemoryAgent(options: {
	name: string;
	systemPrompt: string;
	task: string;
	roots: MemoryRoots;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	registry: ModelRegistry;
	maxTurns: number | undefined;
	maxTimeMinutes: number | undefined;
	signal: AbortSignal;
}): Promise<MemoryAgentResult> {
	const roots = [options.roots.user, options.roots.project];
	let touched = false;
	const tools = confinedTools(options.roots.project, roots, () => {
		touched = true;
	});
	const result = await runSubagent({
		definition: {
			name: options.name,
			description: options.name,
			systemPrompt: options.systemPrompt,
			level: "builtin",
			...(options.maxTurns ? { maxTurns: options.maxTurns } : {}),
			...(options.maxTimeMinutes ? { maxTimeMinutes: options.maxTimeMinutes } : {}),
		},
		prompt: options.task,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		tools,
		cwd: options.roots.project,
		registry: options.registry,
		signal: options.signal,
	});
	for (const root of roots) {
		if (applyDreamOperations(root)) touched = true;
	}
	if (touched) {
		rebuildIndex(options.roots.user, "user");
		rebuildIndex(options.roots.project, "project");
	}
	return { outcome: result.outcome, touched };
}

/** File tools that refuse paths outside the memory directories and never write an index. */
function confinedTools(cwd: string, roots: readonly string[], onWrite: () => void): AgentTool[] {
	const confine = (tool: Tool, writes: boolean): AgentTool => ({
		...tool,
		execute: async (id, params, signal, onUpdate) => {
			const path = resolveToCwd(String((params as { path?: unknown }).path ?? "."), cwd);
			if (!roots.some((root) => isInside(root, path))) {
				throw new Error(`Only the memory directories can be used: ${roots.join(", ")}`);
			}
			if (writes && path.endsWith(INDEX_FILE))
				throw new Error(`${INDEX_FILE} is rebuilt by the runtime; do not edit it.`);
			const result = await tool.execute(id, params, signal, onUpdate);
			if (writes) onWrite();
			return result;
		},
	});
	return [
		confine(createReadTool(cwd), false),
		confine(createLsTool(cwd), false),
		confine(createWriteTool(cwd), true),
		confine(createEditTool(cwd), true),
	];
}

function isInside(root: string, path: string): boolean {
	const inside = relative(root, path);
	return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/**
 * Delete the files a dream listed in `.dream-operations.json` of `root`, then remove the manifest.
 * Returns whether anything was deleted. The manifest is model output: a trust boundary.
 */
function applyDreamOperations(root: string): boolean {
	const manifest = join(root, ".dream-operations.json");
	if (!existsSync(manifest)) return false;
	let deleted = false;
	try {
		const parsed = JSON.parse(readFileSync(manifest, "utf-8")) as { delete?: unknown };
		const paths = Array.isArray(parsed.delete)
			? parsed.delete.filter((entry): entry is string => typeof entry === "string")
			: [];
		for (const entry of paths) {
			const path = join(root, entry);
			if (!isInside(root, path) || !path.endsWith(".md") || path.endsWith(INDEX_FILE) || !existsSync(path)) continue;
			rmSync(path);
			deleted = true;
		}
	} catch {
		// An unreadable manifest deletes nothing.
	}
	rmSync(manifest, { force: true });
	return deleted;
}
