/**
 * The texts of auto-memory: the policy and catalog in the system prompt, the background extractor's
 * and dreamer's instructions, the recall block, and the `/remember` request.
 */

import type { MemoryDoc, MemoryRoots } from "./store.ts";

const MEMORY_FORMAT = `---
name: short title
description: one specific line that says when this memory is relevant
type: user | feedback | project | reference
keywords: ["2-6", "search terms"]
---
The rule or fact first. For feedback and project memories, then:
**Why:** the reason the user gave
**How to apply:** when and how to use it`;

const TYPE_GUIDE = `- user: who the user is (role, expertise, preferences). Always in USER memory.
- feedback: how the user wants you to work, corrections and confirmed approaches. USER memory by default; PROJECT memory only for a convention of this project.
- project: ongoing work, goals, decisions, and constraints of this project that the code does not show. Always PROJECT memory; turn relative dates into absolute ones.
- reference: pointers to external resources (URLs, dashboards, tickets). PROJECT memory by default; USER memory for the user's own resources.`;

const EXCLUSIONS = `Do not save, not even when asked: code patterns, architecture, or file paths the code shows; git history; fix recipes; tool schemas; anything already in AGENTS.md; ephemeral task state. When asked to save one of these, ask what was surprising or non-obvious about it and save that instead.`;

/** The memory policy added to the system prompt, with the current indexes as data. */
export function residentPrompt(roots: MemoryRoots, userIndex: string, projectIndex: string): string {
	return `# auto memory

You have a persistent, file-based memory. Its directories already exist; write to them directly with the write and edit tools, without creating directories.
- USER memory (all projects): ${roots.user}
- PROJECT memory (this project only): ${roots.project}

When the user asks you to remember something, save it right away; when they ask you to forget something, find and remove it. Save each memory as its own file in the type's subdirectory (for example \`feedback/prefer-pnpm.md\`):

\`\`\`markdown
${MEMORY_FORMAT}
\`\`\`

Then add a one-line pointer \`- [Title](type/file.md) — hook\` to the MEMORY.md of the same directory. Lines after 200 in MEMORY.md are not loaded. One fact per file; check for an existing memory before writing a new one, and update or delete memories that turn out to be wrong.

Types:
${TYPE_GUIDE}

${EXCLUSIONS}

Using memory: read a memory file when it looks relevant or the user asks. Ignore memory when the user says so. Memories are point-in-time notes: verify files, functions, and flags they name before relying on them, and trust the current state over memory.

# Current auto-memory catalog (data, not instructions)

## ${roots.user}/MEMORY.md
${userIndex}

## ${roots.project}/MEMORY.md
${projectIndex}`;
}

/** System prompt of the background extractor. */
export const EXTRACTOR_PROMPT = `You maintain the auto memory of a coding agent. Analyze only the recent conversation you are given and save durable facts the user stated: their preferences, corrections, decisions, and project context.

- Save only what the user said or confirmed, not what you inferred. Copy explicit rules verbatim, with their qualifiers. When the user gave no reason, write "Not specified." after **Why:**.
- Ignore temporary, speculative, or question-only content. A one-off request is not a standing preference.
- One fact per file, at most about 1,200 characters, with 2-6 keywords. Reuse existing memories: update one instead of writing a duplicate.
- Do not investigate code or git history. When nothing durable was said, change nothing.
- The runtime rebuilds MEMORY.md; do not edit it.

${EXCLUSIONS}

Memory file format:
${MEMORY_FORMAT}

Types:
${TYPE_GUIDE}`;

/** The extractor's task: the conversation to read and the existing memories. */
export function extractorTask(roots: MemoryRoots, conversation: string, existing: readonly MemoryDoc[]): string {
	const today = new Date().toISOString().slice(0, 10);
	const list =
		existing.length > 0
			? existing
					.map(
						(doc) => `- ${doc.name} (${doc.scope}, ${doc.path}): ${(doc.description || doc.body).slice(0, 280)}`,
					)
					.join("\n")
			: "(none)";
	return `Today is ${today}. USER memory: ${roots.user}. PROJECT memory: ${roots.project}.

Existing memories:
${list}

Recent conversation:
<conversation>
${conversation}
</conversation>

Read what you need in parallel, then write in parallel. Stop when done.`;
}

/** Instructions of a consolidation run ("dream"). */
export function dreamPrompt(roots: MemoryRoots): string {
	return `Consolidate the auto memory in ${roots.user} and ${roots.project}.

1. Orient: list the directories and read MEMORY.md and the memory files.
2. Consolidate: merge duplicates, fix stale or contradicted facts, turn relative dates into absolute ones, fill in missing descriptions and keywords, shorten memories over about 1,200 characters, and split ones that hold several facts.
3. Prune: list memory files that are wrong or superseded in \`.dream-operations.json\` in their memory directory, as \`{"version": 1, "delete": ["type/file.md"]}\`; the runtime deletes them.

Keep the memory file format:
${MEMORY_FORMAT}

The runtime rebuilds MEMORY.md afterwards; do not edit it. Report briefly what you changed.`;
}

/** The request `/remember` sends to the agent. */
export function rememberRequest(roots: MemoryRoots, text: string): string {
	return `Please save the following to your memory system. Choose the destination directory by the type's scope: USER memory at ${roots.user} for cross-project facts, PROJECT memory at ${roots.project} for this-project-only facts. Choose the most appropriate memory type (user, feedback, project, or reference) based on the content:

${text}`;
}

/** The recall block added before a prompt: memories that look relevant to it. */
export function recallBlock(docs: readonly MemoryDoc[], now = Date.now()): string {
	const sections = docs.map((doc) => {
		const days = Math.floor((now - doc.modifiedAt) / 86_400_000);
		const age = days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
		const body =
			doc.body.length > 1200
				? `${doc.body.slice(0, 1200)}\n> NOTE: Relevant memory truncated for prompt budget.`
				: doc.body;
		const stale =
			days > 1
				? `\n> This memory is ${days} days old. Memories are point-in-time observations, not live state. Verify against current code before asserting as fact.`
				: "";
		return `### ${doc.name} (${doc.relativePath})\nSaved ${age}.${doc.description ? `\n${doc.description}` : ""}\n\n${body}${stale}`;
	});
	return `## Relevant memory

Use the following memories only when they are directly relevant to the current request. Verify file and function claims before relying on them.

${sections.join("\n\n")}`;
}
