/**
 * Structured decisions that extensions ask the user: approvals, questions and plan approvals. Hosts
 * that render them implement the optional `approve`, `askQuestions` and `approvePlan` methods of
 * `ExtensionUIContext`; elsewhere the extensions fall back to `select` and `input`.
 */

import { readFile } from "node:fs/promises";
import type { ThinkingLevel } from "@diffra-ai/agent-core";
import { splitBom } from "../utils/text.ts";
import type { ApprovalMode } from "./approval-mode.ts";
import { type ExplainOptions, explainToolCall } from "./explain-tool-call.ts";
import type { ExtensionContext } from "./extensions/types.ts";
import { resolveFastModel } from "./fast-model.ts";
import type { SandboxEscalationRequest } from "./sandbox/escalation.ts";
import type { Settings } from "./settings-schema.ts";
import {
	applyEditsToNormalizedContent,
	type Edit,
	generateEditDiff,
	generateUnifiedPatch,
	normalizeToLF,
} from "./tools/edit-diff.ts";
import { resolveToCwd } from "./tools/path-utils.ts";

/** What a tool call works on, as an approval shows it. */
export type ApprovalSubject =
	| { kind: "command"; command: string }
	| { kind: "edit"; path: string; diff: string | undefined }
	| { kind: "tool" };

/**
 * Why a tool call needs the user: the approval mode asks before it, plan mode cannot tell whether a
 * command is read-only, auto mode blocked it repeatedly or could not review it, or a PreToolUse hook asks.
 */
export type ApprovalCause =
	| { kind: "mode"; mode: ApprovalMode }
	| { kind: "plan-mode" }
	| { kind: "auto-blocked"; reason: string }
	| { kind: "auto-unavailable" }
	| { kind: "hook"; reason: string | undefined };

/** What answering "always" remembers for the rest of the session. */
export type ApprovalRemember = { kind: "tool"; name: string } | { kind: "shell"; roots: string[] } | { kind: "edits" };

/** Approval of one tool call. */
export interface ToolCallApproval {
	kind: "tool-call";
	/** The question as one text, as the `select` fallback shows it. */
	title: string;
	toolName: string;
	toolCallId: string;
	/** The call's arguments. */
	input: Record<string, unknown>;
	subject: ApprovalSubject;
	cause: ApprovalCause;
	/** What "always" remembers; undefined when the request offers only once and no. */
	remember: ApprovalRemember | undefined;
	/** Explain the call in plain language with the fast model. Rejects when no model can answer. */
	explain(options?: ExplainOptions): Promise<string>;
}

/** Approval to run one action again without the sandbox that denied it. */
export interface SandboxApproval {
	kind: "sandbox";
	title: string;
	action: SandboxEscalationRequest;
}

/** An approval the user is asked for. */
export type ApprovalRequest = ToolCallApproval | SandboxApproval;

/** The user's answer to an approval; `always` applies only when the request has `remember`. */
export type ApprovalAnswer = { kind: "once" } | { kind: "always" } | { kind: "deny"; feedback?: string };

/** One option of a question. */
export interface QuestionOption {
	label: string;
	description: string | undefined;
}

/** One question with its options; the user may also answer in their own words or have no preference. */
export interface Question {
	question: string;
	/** A short label for the question, such as "Auth method". */
	header: string;
	options: QuestionOption[];
	multiSelect: boolean;
	/** Index of the option the agent recommends. */
	recommended: number | undefined;
}

/** Questions the agent asks the user in one tool call. */
export interface QuestionsRequest {
	toolCallId: string;
	questions: Question[];
}

/** The answer to one question. */
export type QuestionAnswer =
	| { kind: "options"; labels: string[] }
	| { kind: "text"; text: string }
	| { kind: "no-preference" };

/** A plan the agent asks the user to approve before leaving plan mode. */
export interface PlanApprovalRequest {
	toolCallId: string;
	plan: string;
	/** The plan saved as markdown in the project's `.diffra/plans/`; the user may edit it before approving. */
	planFile: string | undefined;
	/** The mode before plan mode, which "approve" returns to by default. */
	previousMode: ApprovalMode;
	/** Whether the session can run the plan as a goal (`/goal` is available). */
	canRunAsGoal: boolean;
}

/**
 * The user's answer to a plan: approve it, choosing the mode to continue in, whether to run it as a
 * goal, and the model and thinking level to implement it with (undefined keeps the current ones), or keep planning.
 */
export type PlanApprovalAnswer =
	| {
			kind: "approve";
			mode: ApprovalMode;
			goal: boolean;
			model: { provider: string; id: string } | undefined;
			thinkingLevel: ThinkingLevel | undefined;
	  }
	| { kind: "keep-planning"; feedback: string | undefined };

/** Build the approval request for a tool call, with its subject and an `explain` on the fast model. */
export async function createToolCallApproval(
	call: Pick<ToolCallApproval, "title" | "toolName" | "toolCallId" | "input" | "cause" | "remember">,
	settings: Settings,
	ctx: ExtensionContext,
): Promise<ToolCallApproval> {
	return {
		kind: "tool-call",
		...call,
		subject: await describeToolCall(call.toolName, call.input, ctx.cwd),
		explain: async (options) => {
			const model = resolveFastModel(settings, ctx.modelRegistry, ctx.model);
			if (!model) throw new Error("No model is available to explain this call.");
			return explainToolCall(
				{ toolName: call.toolName, input: call.input, cwd: ctx.cwd },
				model,
				ctx.modelRegistry,
				options,
			);
		},
	};
}

const SHELL_TOOLS = new Set(["bash", "powershell"]);
// Diffs of larger files are left out of approvals; the request still names the file.
const MAX_DIFF_SOURCE_BYTES = 1024 * 1024;

// Trust boundary: tool arguments come from the model.
async function describeToolCall(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
): Promise<ApprovalSubject> {
	if (SHELL_TOOLS.has(toolName) && typeof input.command === "string")
		return { kind: "command", command: input.command };
	if ((toolName !== "edit" && toolName !== "write") || typeof input.path !== "string") return { kind: "tool" };
	const path = input.path;
	const before = await readExisting(resolveToCwd(path, cwd));
	if (before !== undefined && before.length > MAX_DIFF_SOURCE_BYTES) return { kind: "edit", path, diff: undefined };
	if (toolName === "write") {
		const content = typeof input.content === "string" ? input.content : undefined;
		const diff =
			content === undefined || content.length > MAX_DIFF_SOURCE_BYTES
				? undefined
				: generateUnifiedPatch(path, before ?? "", content);
		return { kind: "edit", path, diff };
	}
	const edits = Array.isArray(input.edits) ? input.edits.filter(isEdit) : [];
	if (before === undefined || edits.length === 0) return { kind: "edit", path, diff: undefined };
	try {
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(before, edits, path);
		return { kind: "edit", path, diff: generateEditDiff(path, baseContent, newContent, replacements).patch };
	} catch {
		// The edit does not apply; the tool reports why when it runs.
		return { kind: "edit", path, diff: undefined };
	}
}

async function readExisting(path: string): Promise<string | undefined> {
	try {
		return normalizeToLF(splitBom(await readFile(path, "utf-8")).text);
	} catch {
		return undefined;
	}
}

function isEdit(value: unknown): value is Edit {
	return (
		typeof value === "object" &&
		value !== null &&
		"oldText" in value &&
		typeof value.oldText === "string" &&
		"newText" in value &&
		typeof value.newText === "string"
	);
}
