/**
 * Recall: which memories to put before a prompt. A word match picks up to two at once; a model then
 * picks up to five from the memories' titles, descriptions, and keywords.
 */

import type { Api, Model } from "@diffra-ai/ai";
import { uuidv7 } from "@diffra-ai/ai";
import type { ModelRegistry } from "../../core/model-registry.ts";
import type { MemoryDoc } from "./store.ts";

const MAX_FAST_RECALL = 2;
const MAX_MODEL_RECALL = 5;
const MAX_MANIFEST_CHARS = 25_000;
const MODEL_RECALL_TIMEOUT_MS = 30_000;

/** Words of a text: Latin words of 3+ characters and pairs of CJK characters, lower-cased. */
export function tokenize(text: string): Set<string> {
	const tokens = new Set<string>();
	for (const word of text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []) tokens.add(word);
	for (const run of text.match(/[぀-ヿ㐀-鿿가-힯]+/g) ?? []) {
		if (run.length === 1) tokens.add(run);
		for (let index = 0; index < run.length - 1; index++) tokens.add(run.slice(index, index + 2));
	}
	return tokens;
}

/** Up to two memories sharing the most words with `query`; title, description, and keywords count double. */
export function fastRecall(query: string, docs: readonly MemoryDoc[], exclude: ReadonlySet<string>): MemoryDoc[] {
	const words = tokenize(query);
	if (words.size === 0) return [];
	const scored = docs
		.filter((doc) => !exclude.has(doc.path))
		.map((doc) => {
			const head = tokenize(`${doc.name} ${doc.description} ${doc.keywords.join(" ")}`);
			const body = tokenize(doc.body);
			let score = 0;
			for (const word of words) score += head.has(word) ? 2 : body.has(word) ? 1 : 0;
			return { doc, score };
		})
		.filter((entry) => entry.score >= 2)
		.sort((a, b) => b.score - a.score || b.doc.modifiedAt - a.doc.modifiedAt);
	return scored.slice(0, MAX_FAST_RECALL).map((entry) => entry.doc);
}

/** Ask `model` which memories are clearly useful for `query`, from their metadata only. Never rejects. */
export async function modelRecall(
	query: string,
	docs: readonly MemoryDoc[],
	model: Model<Api>,
	registry: ModelRegistry,
	signal: AbortSignal,
): Promise<MemoryDoc[]> {
	if (docs.length === 0) return [];
	let manifest = "";
	for (const doc of docs) {
		const line = `- [${doc.type ?? "memory"}] ${doc.path} (${new Date(doc.modifiedAt).toISOString()}): ${doc.description}; keywords: ${doc.keywords.slice(0, 3).join(", ")}\n`;
		if (manifest.length + line.length > MAX_MANIFEST_CHARS) break;
		manifest += line;
	}
	try {
		const response = await registry.complete(
			model,
			{
				systemPrompt: `Select memories that are clearly useful for answering the user's request: up to ${MAX_MODEL_RECALL}, only when you are certain, possibly none. Reply with only {"selected_memories": ["absolute path", ...]}.`,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: `Request:\n${query}\n\nMemories:\n${manifest}` }],
						timestamp: Date.now(),
					},
				],
			},
			{
				signal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_RECALL_TIMEOUT_MS)]),
				cacheRetention: "none",
				sessionId: uuidv7(),
			},
		);
		const text = response.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("");
		const parsed = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "{}") as { selected_memories?: unknown };
		const paths = Array.isArray(parsed.selected_memories) ? parsed.selected_memories : [];
		return docs.filter((doc) => paths.includes(doc.path)).slice(0, MAX_MODEL_RECALL);
	} catch {
		return [];
	}
}
