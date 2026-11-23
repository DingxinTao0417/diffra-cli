/**
 * The `ask_user_question` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createQuestionsExtension()` to their extension factories.
 *
 * The agent asks one to four questions, each with two to four options and optionally the one it
 * recommends; the user picks options, answers in their own words, or has no preference. Hosts that
 * render questions implement `ui.askQuestions`; elsewhere the tool asks with `select` and `input`.
 * The answers come back as the tool result, so they stay in the transcript.
 */

import { Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import type { Question, QuestionAnswer } from "../../core/decisions.ts";
import type { ExtensionContext, ExtensionFactory, ToolDefinition } from "../../core/extensions/types.ts";

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

const questionsSchema = Type.Object({
	questions: Type.Array(
		Type.Object({
			question: Type.String({ description: "The complete question, ending with a question mark." }),
			header: Type.String({
				description: 'A very short label for the question (at most 12 characters), such as "Auth method".',
			}),
			options: Type.Array(
				Type.Object({
					label: Type.String({ description: "The option in one to five words." }),
					description: Type.Optional(Type.String({ description: "What choosing it means, or its trade-offs." })),
				}),
				{ minItems: 2, maxItems: 4 },
			),
			multiSelect: Type.Optional(Type.Boolean({ description: "Allow choosing several options." })),
			recommended: Type.Optional(
				Type.Integer({ minimum: 0, description: "Index of the option you recommend, if you recommend one." }),
			),
		}),
		{ minItems: 1, maxItems: 4 },
	),
});

const DESCRIPTION = `Ask the user one to four questions when you need a decision only they can make, and wait for the answers.

Use it when the request leaves a choice that changes what you build (an approach, a scope, a trade-off) and you cannot settle it from the code or sensible defaults. Do not use it to ask whether a plan is ready (use exit_plan_mode in plan mode) or for questions you can answer yourself.

Each question has two to four options. The user can always answer in their own words or say they have no preference, so do not add "Other" or "No preference" options. Mark the option you recommend with \`recommended\`.`;

/** `details` of an `ask_user_question` result: the questions and the answers, or that the user dismissed them. */
export type AskUserQuestionDetails =
	| { answered: true; questions: Question[]; answers: QuestionAnswer[] }
	| { answered: false; questions: Question[] };

/** Create the extension that registers `ask_user_question`. */
export function createQuestionsExtension(): ExtensionFactory {
	return (diffra) => {
		diffra.registerTool(createAskUserQuestionToolDefinition());
	};
}

/** Create `ask_user_question`. It never changes anything, so plan mode and every approval mode allow it. */
export function createAskUserQuestionToolDefinition(): ToolDefinition<typeof questionsSchema, AskUserQuestionDetails> {
	return {
		name: ASK_USER_QUESTION_TOOL_NAME,
		label: "AskUserQuestion",
		description: DESCRIPTION,
		promptSnippet: "Ask the user structured questions with options when a decision is theirs to make",
		parameters: questionsSchema,
		annotations: { readOnlyHint: true },
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI)
				throw new Error("No user is available to answer questions. Decide yourself and say what you assumed.");
			const questions = params.questions.map(
				(question): Question => ({
					question: question.question,
					header: question.header,
					options: question.options.map((option) => ({ label: option.label, description: option.description })),
					multiSelect: question.multiSelect === true,
					recommended:
						question.recommended !== undefined && question.recommended < question.options.length
							? question.recommended
							: undefined,
				}),
			);
			const answers = ctx.ui.askQuestions
				? await ctx.ui.askQuestions({ toolCallId, questions }, { signal })
				: await askWithSelect(questions, ctx, signal);
			if (answers === undefined || signal?.aborted) {
				return {
					content: [{ type: "text", text: "The user dismissed the questions without answering." }],
					details: { answered: false, questions },
				};
			}
			const lines = questions.map(
				(question, index) => `${index + 1}. ${question.question}\n   ${formatAnswer(answers[index])}`,
			);
			return {
				content: [{ type: "text", text: `The user answered:\n${lines.join("\n")}` }],
				details: { answered: true, questions, answers },
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const questions = (args.questions ?? []).map((question) => `\n  ${question.question ?? ""}`).join("");
			text.setText(
				`${theme.fg("toolTitle", theme.bold(ASK_USER_QUESTION_TOOL_NAME))}${theme.fg("muted", questions)}`,
			);
			return text;
		},
		renderResult(result, _options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details;
			if (context.isError || !details) {
				text.setText(theme.fg("error", result.content.find((part) => part.type === "text")?.text ?? ""));
			} else if (!details.answered) {
				text.setText(theme.fg("warning", "Questions dismissed"));
			} else {
				text.setText(
					details.questions
						.map(
							(question, index) =>
								`${theme.fg("muted", `${question.header}:`)} ${formatAnswer(details.answers[index])}`,
						)
						.join("\n"),
				);
			}
			return text;
		},
	};
}

const TYPE_ANSWER = "Type an answer";
const NO_PREFERENCE = "No preference";

/** Ask each question with `select`, and `input` for an answer in the user's own words. */
async function askWithSelect(
	questions: Question[],
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
): Promise<QuestionAnswer[] | undefined> {
	const answers: QuestionAnswer[] = [];
	for (const question of questions) {
		const labels = question.options.map(
			(option, index) =>
				`${option.label}${index === question.recommended ? " (recommended)" : ""}${option.description ? `: ${option.description}` : ""}`,
		);
		const choice = await ctx.ui.select(question.question, [...labels, TYPE_ANSWER, NO_PREFERENCE], { signal });
		if (choice === undefined) return undefined;
		if (choice === NO_PREFERENCE) {
			answers.push({ kind: "no-preference" });
		} else if (choice === TYPE_ANSWER) {
			const text = await ctx.ui.input(question.question, undefined, { signal });
			if (text === undefined) return undefined;
			answers.push({ kind: "text", text });
		} else {
			answers.push({ kind: "options", labels: [question.options[labels.indexOf(choice)].label] });
		}
	}
	return answers;
}

function formatAnswer(answer: QuestionAnswer | undefined): string {
	if (answer === undefined || answer.kind === "no-preference") return "No preference; decide yourself.";
	if (answer.kind === "text") return answer.text;
	return answer.labels.join(", ");
}

export default createQuestionsExtension();
