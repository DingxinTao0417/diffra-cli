/**
 * Goal evidence: what the verifier may read. The records of the Goal's turns on the session branch,
 * newest first, each capped in size: user messages, the agent's visible replies, and tool results.
 */

import type { SessionEntry } from "../../core/session-manager.ts";

/** How far a record can prove something. */
export type ProofKind = "user_input" | "delivered_output" | "execution_output" | "external_fact";

/** One record of evidence. A type alias so it serializes as JSON. */
export type EvidenceRecord = {
	uuid: string;
	provenance: string;
	turnId: string;
	proofKind: ProofKind;
	content: string;
};

/** Custom message type of the runtime's continuation prompts. */
export const GOAL_CONTINUATION_TYPE = "goal-continuation";

const GOAL_TOOL_NAMES = new Set(["get_goal", "update_goal"]);
/** Tools that relay other output (subagents, code-mode scripts): they cannot attest facts themselves. */
const RELAY_TOOL_NAMES = new Set(["agent", "codemode"]);

const MAX_RECORD_BYTES = 8_000;
const RECORD_HEAD_BYTES = 3_000;
const MAX_ARGUMENT_CHARS = 1_000;

/** The Goal's records, oldest first; undefined when `evidenceAfter` is no longer on the branch. */
export function collectEvidence(
	branch: readonly SessionEntry[],
	evidenceAfter: string | null,
): EvidenceRecord[] | undefined {
	const start = evidenceAfter === null ? 0 : branch.findIndex((entry) => entry.id === evidenceAfter) + 1;
	if (start === 0 && evidenceAfter !== null) return undefined;
	const records: EvidenceRecord[] = [];
	const toolArguments = new Map<string, string>();
	let turn = 0;
	const add = (entry: SessionEntry, provenance: string, proofKind: ProofKind, content: string) => {
		if (content.trim() === "") return;
		records.push({
			uuid: entry.id,
			provenance,
			turnId: `turn-${Math.max(turn, 1)}`,
			proofKind,
			content: capRecord(content),
		});
	};
	for (const entry of branch.slice(start)) {
		if (entry.type === "custom_message" && entry.customType === GOAL_CONTINUATION_TYPE) turn++;
		if (entry.type !== "message") continue;
		const message = entry.message;
		switch (message.role) {
			case "user":
				turn++;
				add(entry, "user_message", "user_input", textOf(message.content));
				break;
			case "assistant":
				for (const part of message.content) {
					if (part.type === "toolCall") toolArguments.set(part.id, JSON.stringify(part.arguments));
				}
				add(entry, "assistant_output", "delivered_output", textOf(message.content));
				break;
			case "toolResult": {
				if (GOAL_TOOL_NAMES.has(message.toolName)) break;
				const args = (toolArguments.get(message.toolCallId) ?? "{}").slice(0, MAX_ARGUMENT_CHARS);
				const header = `${message.toolName} ${args}${message.isError ? " (error)" : ""}`;
				add(
					entry,
					`tool_result:${message.toolName}`,
					RELAY_TOOL_NAMES.has(message.toolName) ? "execution_output" : "external_fact",
					`${header}\n${textOf(message.content)}`,
				);
				break;
			}
		}
	}
	return records;
}

/** Text parts of message content; images and thinking are left out. */
function textOf(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
}

/** Records over 8,000 bytes keep their first 3,000 bytes and their end, with a marker between. */
function capRecord(text: string): string {
	const bytes = Buffer.from(text, "utf-8");
	if (bytes.length <= MAX_RECORD_BYTES) return text;
	const marker = `\n[... ${bytes.length - MAX_RECORD_BYTES} bytes omitted ...]\n`;
	const tail = MAX_RECORD_BYTES - RECORD_HEAD_BYTES - Buffer.byteLength(marker);
	return `${bytes.subarray(0, RECORD_HEAD_BYTES).toString("utf-8")}${marker}${bytes.subarray(bytes.length - tail).toString("utf-8")}`;
}
