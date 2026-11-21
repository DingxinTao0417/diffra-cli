/**
 * The auto-memory store: a user memory directory shared by all projects and a project memory directory
 * per git repository, each with one Markdown file per memory under `user/`, `feedback/`, `project/`,
 * or `reference/`, and a `MEMORY.md` index rebuilt from those files.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { getAgentDir } from "../../config.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryScope = "user" | "project";

/** One memory file. */
export interface MemoryDoc {
	scope: MemoryScope;
	/** Absolute path. */
	path: string;
	/** Path relative to the scope's directory, as the index links it. */
	relativePath: string;
	name: string;
	description: string;
	type: MemoryType | undefined;
	keywords: string[];
	body: string;
	modifiedAt: number;
}

export interface MemoryRoots {
	user: string;
	project: string;
}

export const INDEX_FILE = "MEMORY.md";
const MAX_INDEX_LINES = 200;
const MAX_INDEX_CHARS = 25_000;
const MAX_ENTRY_CHARS = 150;
const MAX_SCANNED_FILES = 200;

/**
 * The memory directories: `<base>/memories/` for the user and `<base>/projects/<repo>/memory/` for the
 * git repository around `cwd` (or `cwd` itself outside a repository). The base is the agent directory,
 * or `DIFFRA_MEMORY_BASE_DIR`.
 */
export function memoryRoots(cwd: string): MemoryRoots {
	const base = process.env.DIFFRA_MEMORY_BASE_DIR?.trim() || getAgentDir();
	const anchor = findGitRoot(cwd) ?? resolve(cwd);
	return { user: join(base, "memories"), project: join(base, "projects", sanitizePath(anchor), "memory") };
}

function findGitRoot(cwd: string): string | undefined {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** A directory name for a path: letters and digits kept, everything else `-`. */
export function sanitizePath(path: string): string {
	return path.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "root";
}

/** Create the directories so writes can go straight into them. */
export function ensureRoots(roots: MemoryRoots): void {
	for (const root of [roots.user, roots.project]) {
		for (const type of MEMORY_TYPES) mkdirSync(join(root, type), { recursive: true });
	}
}

/** Every memory file of `scope`, newest first. */
export function scanMemories(root: string, scope: MemoryScope): MemoryDoc[] {
	const docs: MemoryDoc[] = [];
	for (const type of MEMORY_TYPES) {
		const dir = join(root, type);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".md")) continue;
			const path = join(dir, entry);
			try {
				docs.push(readMemory(path, root, scope));
			} catch {
				// An unreadable or malformed file is left out; the extractor and dream can fix it.
			}
		}
	}
	return docs.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

function readMemory(path: string, root: string, scope: MemoryScope): MemoryDoc {
	const { frontmatter, body } = parseFrontmatter(readFileSync(path, "utf-8"));
	const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	const type = MEMORY_TYPES.find((candidate) => candidate === frontmatter.type);
	const keywords = Array.isArray(frontmatter.keywords)
		? frontmatter.keywords.filter((keyword): keyword is string => typeof keyword === "string")
		: [];
	const relativePath = relative(root, path).replaceAll("\\", "/");
	return {
		scope,
		path,
		relativePath,
		name: text(frontmatter.name) || relativePath.replace(/\.md$/, ""),
		description: text(frontmatter.description),
		type,
		keywords,
		body: body.trim(),
		modifiedAt: statSync(path).mtimeMs,
	};
}

/**
 * Write `MEMORY.md` of a directory from its memory files: one `- [Title](path) — hook` line each,
 * within 200 lines and 25,000 characters. Entries of up to 150 characters get room first; one that
 * does not fit is left out whole, and a warning names what was left out.
 */
export function rebuildIndex(root: string, scope: MemoryScope): string {
	const all = scanMemories(root, scope);
	const docs = all.slice(0, MAX_SCANNED_FILES);
	const lines = docs.map((doc) => `- [${doc.name}](${doc.relativePath}) — ${doc.description || doc.type || "memory"}`);
	const kept = new Set<number>();
	let chars = 0;
	const order = lines.map((line, index) => ({ line, index })).sort((a, b) => rank(a.line) - rank(b.line));
	for (const { line, index } of order) {
		if (kept.size >= MAX_INDEX_LINES || chars + line.length + 1 > MAX_INDEX_CHARS) continue;
		kept.add(index);
		chars += line.length + 1;
	}
	const dropped = docs.filter((_doc, index) => !kept.has(index)).map((doc) => doc.name);
	let content = lines.filter((_line, index) => kept.has(index)).join("\n");
	if (dropped.length > 0) {
		const names = dropped
			.slice(0, 3)
			.map((name) => `"${name.slice(0, 60)}"`)
			.join(", ");
		content += `\n\n> WARNING: MEMORY.md is over its limit. Only part of it was loaded. Dropped ${dropped.length} of ${lines.length} entries: ${names}${dropped.length > 3 ? `, +${dropped.length - 3} more` : ""}.`;
	}
	if (all.length > docs.length) {
		content += `\n\n> NOTE: MEMORY.md does not list every topic file (${docs.length} of ${all.length} listed, newest first).`;
	}
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, INDEX_FILE), content ? `${content}\n` : "");
	return content;
}

function rank(line: string): number {
	return line.length <= MAX_ENTRY_CHARS ? 0 : 1;
}

/** The index of a directory as the model sees it; empty indexes say so. */
export function readIndex(root: string): string {
	const path = join(root, INDEX_FILE);
	const text = existsSync(path) ? readFileSync(path, "utf-8").trim() : "";
	return text || "Your MEMORY.md is currently empty. When you save new memories, they will appear here.";
}
