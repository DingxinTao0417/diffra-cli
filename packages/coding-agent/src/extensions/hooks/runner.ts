/**
 * Running one hook. A command hook gets the event as JSON on stdin; exit 0 succeeds (stdout may be a
 * JSON result), exit 2 blocks (stderr is the reason), other exits warn. HTTP hooks POST the event; prompt
 * hooks ask a model. Failures and timeouts never stop diffra: they come back as `error` results.
 */

import { spawn } from "node:child_process";
import type { Api, Model } from "@diffra-ai/ai";
import { uuidv7 } from "@diffra-ai/ai";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { getPowerShellConfig, getShellConfig, getShellEnv, killProcessTree } from "../../utils/shell.ts";
import type { HookConfig, HookEventName } from "./config.ts";

/** The JSON a hook can print (stdout of a command hook): a trust boundary, read field by field. */
export interface HookOutput {
	continue?: boolean;
	stopReason?: string;
	suppressOutput?: boolean;
	systemMessage?: string;
	decision?: "ask" | "block" | "deny" | "approve" | "allow";
	reason?: string;
	hookSpecificOutput?: {
		hookEventName?: string;
		permissionDecision?: "allow" | "deny" | "ask";
		permissionDecisionReason?: string;
		updatedInput?: unknown;
		additionalContext?: string;
		watchPaths?: unknown;
	};
}

/** The JSON a hook receives: the common fields and the event's own. */
export type HookInput = { hook_event_name: HookEventName } & Record<string, unknown>;

/** `blocking` is exit code 2 (or a prompt hook answering not ok); `error` is any failure, which does not block. */
export type HookResult =
	| { kind: "success"; hook: HookConfig; output: HookOutput }
	| { kind: "blocking"; hook: HookConfig; output: HookOutput }
	| { kind: "error"; hook: HookConfig; message: string; output?: HookOutput };

export interface HookRunContext {
	cwd: string;
	shellPath: string | undefined;
	registry: ModelRegistry;
	model: Model<Api> | undefined;
	signal?: AbortSignal;
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_HTTP_OUTPUT_CHARS = 10_000;
/** Events whose plain-text stdout is context for the model rather than a message for the user. */
const CONTEXT_EVENTS = new Set<HookEventName>(["SessionStart", "UserPromptSubmit"]);

/** Run `hook` with `input` and read its result. Never rejects. */
export async function runHook(hook: HookConfig, input: HookInput, ctx: HookRunContext): Promise<HookResult> {
	try {
		switch (hook.type) {
			case "command":
				return await runCommandHook(hook, input, ctx);
			case "http":
				return await runHttpHook(hook, input, ctx);
			case "prompt":
				return await runPromptHook(hook, input, ctx);
		}
	} catch (error) {
		return { kind: "error", hook, message: error instanceof Error ? error.message : String(error) };
	}
}

async function runCommandHook(
	hook: Extract<HookConfig, { type: "command" }>,
	input: HookInput,
	ctx: HookRunContext,
): Promise<HookResult> {
	const shell = hook.shell === "powershell" ? getPowerShellConfig() : getShellConfig(ctx.shellPath);
	const env = { ...getShellEnv(), DIFFRA_PROJECT_DIR: ctx.cwd, CLAUDE_PROJECT_DIR: ctx.cwd, ...hook.env };
	const child = spawn(shell.shell, [...shell.args, hook.command], {
		cwd: ctx.cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});
	const stdout = collect(child.stdout);
	const stderr = collect(child.stderr);
	child.stdin.on("error", () => {
		// The hook may exit without reading stdin (EPIPE); that is not a failure.
	});
	child.stdin.end(JSON.stringify(input));

	let timedOut = false;
	const stop = () => {
		if (child.pid !== undefined) killProcessTree(child.pid);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		stop();
	}, hook.timeoutMs);
	ctx.signal?.addEventListener("abort", stop, { once: true });
	const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
		child.once("error", (error) => resolve({ code: null, error }));
		child.once("close", (code) => resolve({ code }));
	});
	clearTimeout(timer);
	ctx.signal?.removeEventListener("abort", stop);

	if (exit.error) return { kind: "error", hook, message: `Failed to start hook: ${exit.error.message}` };
	if (timedOut) return { kind: "error", hook, message: `Hook timed out after ${hook.timeoutMs / 1000}s` };
	if (ctx.signal?.aborted) return { kind: "error", hook, message: "Hook was cancelled" };
	const out = stdout().trim();
	const err = stderr().trim();
	if (exit.code === 2) {
		const parsed = parseJsonObject(err);
		return { kind: "blocking", hook, output: parsed ?? { decision: "deny", reason: err || "Blocked by hook" } };
	}
	if (exit.code !== 0) {
		return {
			kind: "error",
			hook,
			message: `Hook exited with code ${exit.code ?? "unknown"}`,
			output: { decision: "allow", systemMessage: `Warning: ${err || out || `hook exited with code ${exit.code}`}` },
		};
	}
	return readSuccessOutput(hook, out || err, input.hook_event_name);
}

async function runHttpHook(
	hook: Extract<HookConfig, { type: "http" }>,
	input: HookInput,
	ctx: HookRunContext,
): Promise<HookResult> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	for (const [name, value] of Object.entries(hook.headers ?? {}))
		headers[name] = interpolate(value, hook.allowedEnvVars);
	const signals = [AbortSignal.timeout(hook.timeoutMs), ...(ctx.signal ? [ctx.signal] : [])];
	const response = await fetch(hook.url, {
		method: "POST",
		headers,
		body: JSON.stringify(input),
		redirect: "manual",
		signal: AbortSignal.any(signals),
	});
	const body = (await response.text()).slice(0, MAX_HTTP_OUTPUT_CHARS).trim();
	if (response.status < 200 || response.status >= 300) {
		return { kind: "error", hook, message: `Hook endpoint returned HTTP ${response.status}` };
	}
	if (!body) return { kind: "success", hook, output: {} };
	const json = (response.headers.get("content-type") ?? "").includes("application/json")
		? parseJsonObject(body)
		: undefined;
	return { kind: "success", hook, output: json ?? { systemMessage: body } };
}

async function runPromptHook(
	hook: Extract<HookConfig, { type: "prompt" }>,
	input: HookInput,
	ctx: HookRunContext,
): Promise<HookResult> {
	if (!ctx.model) return { kind: "error", hook, message: "No model is available for the prompt hook" };
	const signals = [AbortSignal.timeout(hook.timeoutMs), ...(ctx.signal ? [ctx.signal] : [])];
	const response = await ctx.registry.complete(
		ctx.model,
		{
			systemPrompt:
				'You evaluate an event of a coding agent for a hook. Reply with only a JSON object: {"ok": true or false, "reason": "why, when not ok", "additionalContext": "optional context for the agent"}.',
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: hook.prompt.replaceAll("$ARGUMENTS", JSON.stringify(input)) }],
					timestamp: Date.now(),
				},
			],
		},
		{ signal: AbortSignal.any(signals), cacheRetention: "none", sessionId: uuidv7() },
	);
	const text = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	const answer = parseJsonObject(/\{[\s\S]*\}/.exec(text)?.[0] ?? "") as
		| { ok?: unknown; reason?: unknown; additionalContext?: unknown }
		| undefined;
	if (!answer || typeof answer.ok !== "boolean")
		return { kind: "error", hook, message: "The prompt hook did not answer with {ok}" };
	const context =
		typeof answer.additionalContext === "string"
			? { hookSpecificOutput: { additionalContext: answer.additionalContext } }
			: {};
	if (answer.ok) return { kind: "success", hook, output: context };
	return {
		kind: "blocking",
		hook,
		output: {
			decision: "block",
			reason: typeof answer.reason === "string" ? answer.reason : "Blocked by prompt hook",
			...context,
		},
	};
}

/** Exit-0 output: a JSON object, or text that becomes context or a message. */
function readSuccessOutput(hook: HookConfig, text: string, event: HookEventName): HookResult {
	if (!text) return { kind: "success", hook, output: {} };
	const parsed = parseJsonObject(text);
	if (parsed) return { kind: "success", hook, output: parsed };
	if (text.startsWith("{")) return { kind: "error", hook, message: "Hook printed invalid JSON" };
	const plain = text
		.split("\n")
		.map((line) => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""))
		.join("\n");
	return {
		kind: "success",
		hook,
		output: CONTEXT_EVENTS.has(event)
			? { hookSpecificOutput: { additionalContext: plain } }
			: { systemMessage: plain },
	};
}

/** A JSON object, also when wrapped in a JSON string; undefined for anything else. */
function parseJsonObject(text: string): HookOutput | undefined {
	if (!text) return undefined;
	try {
		let value: unknown = JSON.parse(text);
		if (typeof value === "string") value = JSON.parse(value);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as HookOutput) : undefined;
	} catch {
		return undefined;
	}
}

/** `${VAR}` and `$VAR` become the variable's value when it is allowed, an empty string otherwise. */
function interpolate(value: string, allowed: readonly string[]): string {
	return value.replace(
		/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g,
		(_match, braced: string | undefined, bare: string | undefined) => {
			const name = braced ?? bare ?? "";
			return allowed.includes(name) ? (process.env[name] ?? "") : "";
		},
	);
}

/** Collect a stream, keeping at most 1 MiB. */
function collect(stream: NodeJS.ReadableStream): () => string {
	const chunks: Buffer[] = [];
	let size = 0;
	stream.on("data", (chunk: Buffer) => {
		if (size >= MAX_OUTPUT_BYTES) return;
		const part = chunk.subarray(0, MAX_OUTPUT_BYTES - size);
		chunks.push(part);
		size += part.length;
	});
	return () => Buffer.concat(chunks).toString("utf-8");
}
