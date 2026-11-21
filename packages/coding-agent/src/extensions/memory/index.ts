/**
 * Auto-memory as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createMemoryExtension()` to their extension factories.
 *
 * Each run gets the memory policy and the current indexes in the system prompt, and memories that
 * match the prompt; a model picks more while the run goes on. After a run that answered a new user
 * message, a background agent saves durable facts from it; after enough sessions a background dream
 * consolidates the memory. `/memory`, `/remember`, `/forget`, and `/dream` manage it.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@diffra-ai/agent-core";
import { uuidv7 } from "@diffra-ai/ai";
import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { runMemoryAgent } from "./memory-agent.ts";
import {
	dreamPrompt,
	EXTRACTOR_PROMPT,
	extractorTask,
	recallBlock,
	rememberRequest,
	residentPrompt,
} from "./prompts.ts";
import { fastRecall, modelRecall } from "./recall.ts";
import {
	ensureRoots,
	type MemoryDoc,
	type MemoryRoots,
	memoryRoots,
	readIndex,
	rebuildIndex,
	scanMemories,
} from "./store.ts";

const RECALL_TYPE = "memory-recall";
const EXTRACT_TAIL_MESSAGES = 40;
const DREAM_MIN_HOURS = 24;
const DREAM_MIN_SESSIONS = 5;

/** State next to a project's memory directory: what was already extracted and when it last dreamed. */
interface MemoryMeta {
	extractedThrough?: { sessionId: string; entryId: string };
	lastDreamAt?: number;
	sessionsSinceDream?: string[];
}

/** Create the auto-memory extension. */
export function createMemoryExtension(): ExtensionFactory {
	return (diffra) => {
		let roots: MemoryRoots | undefined;
		let autoMemory: boolean | undefined;
		let autoDream: boolean | undefined;
		let wroteMemoryThisRun = false;
		let background: Promise<void> = Promise.resolve();
		let recallAbort: AbortController | undefined;
		// Background agents of a session stop with it: its context cannot be used afterwards.
		let stopped = true;
		let backgroundAbort = new AbortController();
		const surfaced = new Set<string>();

		const settings = () => diffra.getSettings().memory;
		const memoryOn = () =>
			autoMemory ?? settings()?.enableManagedAutoMemory ?? SETTINGS_DEFAULTS.memory.enableManagedAutoMemory;
		const dreamOn = () =>
			autoDream ?? settings()?.enableManagedAutoDream ?? SETTINGS_DEFAULTS.memory.enableManagedAutoDream;
		const allDocs = (current: MemoryRoots) => [
			...scanMemories(current.project, "project"),
			...scanMemories(current.user, "user"),
		];

		diffra.on("session_start", (_event, ctx) => {
			stopped = false;
			backgroundAbort = new AbortController();
			roots = memoryRoots(ctx.cwd);
			ensureRoots(roots);
			surfaced.clear();
			const meta = readMeta(roots);
			const sessionId = ctx.sessionManager.getSessionId();
			if (!meta.sessionsSinceDream?.includes(sessionId)) {
				writeMeta(roots, { ...meta, sessionsSinceDream: [...(meta.sessionsSinceDream ?? []), sessionId] });
			}
		});

		diffra.on("session_shutdown", () => {
			stopped = true;
			backgroundAbort.abort();
			recallAbort?.abort();
		});

		diffra.on("before_agent_start", (event, ctx) => {
			const current = roots;
			if (!current) return undefined;
			wroteMemoryThisRun = false;
			event.systemPromptOptions.sections.auto_memory = residentPrompt(
				current,
				readIndex(current.user),
				readIndex(current.project),
			);
			if (event.messageType !== "user") return undefined;
			const docs = allDocs(current);
			const fast = fastRecall(event.prompt, docs, surfaced);
			for (const doc of fast) surfaced.add(doc.path);
			startModelRecall(event.prompt, docs, ctx);
			return fast.length > 0
				? { message: { customType: RECALL_TYPE, content: recallBlock(fast), display: false } }
				: undefined;
		});

		/** Pick more memories with a model; they join the run at its next turn, or are dropped when it ended. */
		function startModelRecall(prompt: string, docs: readonly MemoryDoc[], ctx: ExtensionContext): void {
			recallAbort?.abort();
			const model = resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model);
			const candidates = docs.filter((doc) => !surfaced.has(doc.path));
			if (!model || candidates.length === 0) return;
			const controller = new AbortController();
			recallAbort = controller;
			void modelRecall(prompt, candidates, model, ctx.modelRegistry, controller.signal).then((selected) => {
				const fresh = selected.filter((doc) => !surfaced.has(doc.path));
				if (controller.signal.aborted || fresh.length === 0 || ctx.isIdle()) return;
				for (const doc of fresh) surfaced.add(doc.path);
				diffra.sendMessage(
					{ customType: RECALL_TYPE, content: recallBlock(fresh), display: false },
					{ deliverAs: "steer" },
				);
			});
		}

		diffra.on("tool_call", (event) => {
			const current = roots;
			if (!current || (event.toolName !== "write" && event.toolName !== "edit")) return undefined;
			const path = String((event.input as { path?: unknown }).path ?? "");
			if ([current.user, current.project].some((root) => path.startsWith(root))) wroteMemoryThisRun = true;
			return undefined;
		});

		diffra.on("agent_settled", (event, ctx) => {
			const current = roots;
			if (!current || event.aborted || !memoryOn()) return;
			const skip = wroteMemoryThisRun;
			const dreaming = dreamOn();
			const signal = backgroundAbort.signal;
			background = background
				.then(async () => {
					if (!skip && !stopped) await extract(current, ctx, signal);
					if (dreaming && !stopped) await maybeDream(current, ctx, signal);
				})
				.catch((error: unknown) => {
					// After the session ended there is no one to tell; its next session extracts again.
					if (stopped) return;
					ctx.ui.notify(
						`Auto memory failed: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
				});
		});

		/** Save durable facts from the messages since the last extraction. */
		async function extract(current: MemoryRoots, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
			const branch = ctx.sessionManager.getBranch();
			const meta = readMeta(current);
			const sessionId = ctx.sessionManager.getSessionId();
			const cursor = meta.extractedThrough?.sessionId === sessionId ? meta.extractedThrough.entryId : undefined;
			const start = cursor ? branch.findIndex((entry) => entry.id === cursor) + 1 : 0;
			const fresh = branch.slice(start);
			const messages = fresh.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			if (!messages.some((message) => message.role === "user")) return;
			const model = resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model);
			const last = branch.at(-1);
			if (!model || !last) return;
			await runMemoryAgent({
				name: "managed-auto-memory-extractor",
				systemPrompt: EXTRACTOR_PROMPT,
				task: extractorTask(current, transcript(messages.slice(-EXTRACT_TAIL_MESSAGES)), allDocs(current)),
				roots: current,
				model,
				thinkingLevel: "off",
				registry: ctx.modelRegistry,
				maxTurns: limit(settings()?.agentMaxTurns, 5),
				maxTimeMinutes: limit(settings()?.agentTimeoutMinutes, 2),
				signal,
			});
			// An interrupted extraction leaves the cursor, so the messages are read again next time.
			if (signal.aborted) return;
			writeMeta(current, { ...readMeta(current), extractedThrough: { sessionId, entryId: last.id } });
		}

		/** Dream when a day and five other sessions have passed since the last dream. */
		async function maybeDream(current: MemoryRoots, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
			const meta = readMeta(current);
			const sessionId = ctx.sessionManager.getSessionId();
			const others = (meta.sessionsSinceDream ?? []).filter((id) => id !== sessionId);
			const hours = (Date.now() - (meta.lastDreamAt ?? 0)) / 3_600_000;
			if (hours < DREAM_MIN_HOURS || others.length < DREAM_MIN_SESSIONS) return;
			await dream(current, ctx, signal);
		}

		async function dream(current: MemoryRoots, ctx: ExtensionContext, signal: AbortSignal): Promise<boolean> {
			const model = resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model);
			if (!model) return false;
			const sessionId = ctx.sessionManager.getSessionId();
			const result = await runMemoryAgent({
				name: "managed-auto-memory-dreamer",
				systemPrompt: "You consolidate the auto memory of a coding agent.",
				task: dreamPrompt(current),
				roots: current,
				model,
				thinkingLevel: "off",
				registry: ctx.modelRegistry,
				maxTurns: limit(settings()?.agentMaxTurns, 8),
				maxTimeMinutes: limit(settings()?.agentTimeoutMinutes, 5),
				signal,
			});
			if (signal.aborted) return false;
			writeMeta(current, { ...readMeta(current), lastDreamAt: Date.now(), sessionsSinceDream: [sessionId] });
			return result.touched;
		}

		diffra.registerCommand("memory", {
			description: "Show auto memory and turn it or dreaming on or off for this session",
			handler: async (_args, ctx) => {
				const current = roots ?? memoryRoots(ctx.cwd);
				const status = `Auto memory: ${memoryOn() ? "on" : "off"} · Auto dream: ${dreamOn() ? "on" : "off"}\nUser memory: ${current.user}\nProject memory: ${current.project}`;
				if (!ctx.hasUI) {
					ctx.ui.notify(status, "info");
					return;
				}
				const choices = [
					`${memoryOn() ? "Turn off" : "Turn on"} auto memory for this session`,
					`${dreamOn() ? "Turn off" : "Turn on"} auto dream for this session`,
					"Show user MEMORY.md",
					"Show project MEMORY.md",
				];
				const choice = await ctx.ui.select(status, choices);
				if (choice === choices[0]) autoMemory = !memoryOn();
				else if (choice === choices[1]) autoDream = !dreamOn();
				else if (choice === choices[2]) ctx.ui.notify(readIndex(current.user), "info");
				else if (choice === choices[3]) ctx.ui.notify(readIndex(current.project), "info");
			},
		});

		diffra.registerCommand("remember", {
			description: "Ask the agent to save something to auto memory",
			handler: async (args, ctx) => {
				const text = args.trim();
				if (!text) {
					ctx.ui.notify("Usage: /remember <text to remember>", "error");
					return;
				}
				diffra.sendUserMessage(
					rememberRequest(roots ?? memoryRoots(ctx.cwd), text),
					ctx.isIdle() ? undefined : { deliverAs: "followUp" },
				);
			},
		});

		diffra.registerCommand("forget", {
			description: "Remove auto-memory entries that match a description",
			handler: async (args, ctx) => {
				const query = args.trim();
				if (!query) {
					ctx.ui.notify("Usage: /forget <memory text to remove>", "error");
					return;
				}
				const current = roots ?? memoryRoots(ctx.cwd);
				try {
					const removed = await forget(query, current, ctx);
					ctx.ui.notify(
						removed.length > 0
							? `Forgot ${removed.length} ${removed.length === 1 ? "memory" : "memories"}:\n${removed.map((doc) => `- ${doc.name} (${doc.scope})`).join("\n")}`
							: `No managed auto-memory entries matched: ${query}`,
						"info",
					);
				} catch (error) {
					ctx.ui.notify(
						`Failed to process /forget: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				}
			},
		});

		diffra.registerCommand("dream", {
			description: "Consolidate auto memory now",
			handler: async (_args, ctx) => {
				const current = roots ?? memoryRoots(ctx.cwd);
				ctx.ui.notify("Consolidating auto memory...", "info");
				try {
					const changed = await dream(current, ctx, backgroundAbort.signal);
					ctx.ui.notify(changed ? "Auto memory consolidated." : "Auto memory is already consolidated.", "info");
				} catch (error) {
					ctx.ui.notify(
						`Failed to process /dream: ${error instanceof Error ? error.message : String(error)}`,
						"error",
					);
				}
			},
		});

		/** Let a model pick the memories `query` describes, then delete them. */
		async function forget(query: string, current: MemoryRoots, ctx: ExtensionContext): Promise<MemoryDoc[]> {
			const docs = allDocs(current);
			const model = resolveFastModel(diffra.getSettings(), ctx.modelRegistry, ctx.model);
			if (!model || docs.length === 0) return [];
			const manifest = docs.map((doc) => `- ${doc.path}: ${doc.name}. ${doc.description}`).join("\n");
			const response = await ctx.modelRegistry.complete(
				model,
				{
					systemPrompt:
						'Pick the memories the user wants removed. Reply with only {"forget": ["absolute path", ...]}; an empty list when none clearly match.',
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: `Remove: ${query}\n\nMemories:\n${manifest}` }],
							timestamp: Date.now(),
						},
					],
				},
				{ cacheRetention: "none", sessionId: uuidv7() },
			);
			const text = response.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("");
			const parsed = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "{}") as { forget?: unknown };
			const paths = Array.isArray(parsed.forget) ? parsed.forget : [];
			const removed = docs.filter((doc) => paths.includes(doc.path));
			for (const doc of removed) rmSync(doc.path, { force: true });
			if (removed.length > 0) {
				rebuildIndex(current.user, "user");
				rebuildIndex(current.project, "project");
			}
			return removed;
		}
	};
}

/** The meta file sits next to the project memory directory. */
function metaPath(roots: MemoryRoots): string {
	return join(dirname(roots.project), "meta.json");
}

function readMeta(roots: MemoryRoots): MemoryMeta {
	try {
		return JSON.parse(readFileSync(metaPath(roots), "utf-8")) as MemoryMeta;
	} catch {
		return {};
	}
}

function writeMeta(roots: MemoryRoots, meta: MemoryMeta): void {
	const path = metaPath(roots);
	if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(meta, null, 2));
}

/** A limit setting: unset uses the default, 0 means none. */
function limit(value: number | undefined, fallback: number): number | undefined {
	if (value === undefined) return fallback;
	return value > 0 ? value : undefined;
}

/** The text of user and assistant messages, for the extractor. */
function transcript(messages: readonly AgentMessage[]): string {
	return messages
		.flatMap((message) => {
			if (message.role !== "user" && message.role !== "assistant") return [];
			const content = message.content;
			const text =
				typeof content === "string"
					? content
					: content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
			return text.trim() ? [`${message.role}: ${text.trim()}`] : [];
		})
		.join("\n\n");
}

export default createMemoryExtension();
