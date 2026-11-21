import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fastRecall, tokenize } from "../src/extensions/memory/recall.ts";
import { memoryRoots, readIndex, rebuildIndex, sanitizePath, scanMemories } from "../src/extensions/memory/store.ts";

const memory = (name: string, description: string, body: string, keywords: string[] = []) =>
	`---\nname: ${name}\ndescription: ${description}\ntype: feedback\nkeywords: ${JSON.stringify(keywords)}\n---\n${body}\n`;

describe("memory store", () => {
	const directories: string[] = [];
	const temp = () => {
		const dir = mkdtempSync(join(tmpdir(), "diffra-memory-"));
		directories.push(dir);
		return dir;
	};
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
		vi.unstubAllEnvs();
	});

	it("puts user memory under the base and project memory per git repository", () => {
		const base = temp();
		const repo = join(temp(), "my repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		mkdirSync(join(repo, "src", "deep"), { recursive: true });
		vi.stubEnv("DIFFRA_MEMORY_BASE_DIR", base);
		const roots = memoryRoots(join(repo, "src", "deep"));
		expect(roots.user).toBe(join(base, "memories"));
		expect(roots.project).toBe(join(base, "projects", sanitizePath(repo), "memory"));
	});

	it("rebuilds MEMORY.md from the memory files and says when it is empty", () => {
		const root = temp();
		expect(readIndex(root)).toContain("Your MEMORY.md is currently empty.");
		mkdirSync(join(root, "feedback"));
		writeFileSync(
			join(root, "feedback", "pnpm.md"),
			memory("Use pnpm", "The user prefers pnpm over npm", "Use pnpm."),
		);
		rebuildIndex(root, "user");
		expect(readFileSync(join(root, "MEMORY.md"), "utf-8")).toBe(
			"- [Use pnpm](feedback/pnpm.md) — The user prefers pnpm over npm\n",
		);
		expect(scanMemories(root, "user")[0]).toMatchObject({ name: "Use pnpm", type: "feedback", scope: "user" });
	});

	it("lists at most 200 memory files and says so", () => {
		const root = temp();
		mkdirSync(join(root, "project"));
		for (let index = 0; index < 205; index++) {
			writeFileSync(join(root, "project", `m${index}.md`), memory(`Memory ${index}`, `fact ${index}`, "body"));
		}
		const index = rebuildIndex(root, "project");
		expect(index.split("\n").filter((line) => line.startsWith("- ["))).toHaveLength(200);
		expect(index).toContain("> NOTE: MEMORY.md does not list every topic file (200 of 205 listed, newest first).");
	});

	it("leaves out whole entries over the 25,000-character budget and warns", () => {
		const root = temp();
		mkdirSync(join(root, "project"));
		for (let index = 0; index < 120; index++) {
			writeFileSync(join(root, "project", `m${index}.md`), memory(`Memory ${index}`, "x".repeat(240), "body"));
		}
		const index = rebuildIndex(root, "project");
		expect(index).toMatch(
			/> WARNING: MEMORY\.md is over its limit\. Only part of it was loaded\. Dropped \d+ of 120 entries:/,
		);
		expect(index.length).toBeLessThan(26_000);
	});
});

describe("recall", () => {
	it("tokenizes words and CJK character pairs", () => {
		expect([...tokenize("Use pnpm for 测试用例")]).toEqual(["use", "pnpm", "for", "测试", "试用", "用例"]);
	});

	it("picks at most two memories that share words with the prompt", () => {
		const doc = (path: string, name: string, keywords: string[], modifiedAt: number) => ({
			scope: "user" as const,
			path,
			relativePath: path,
			name,
			description: "",
			type: "feedback" as const,
			keywords,
			body: "",
			modifiedAt,
		});
		const docs = [
			doc("a", "Package manager", ["pnpm"], 1),
			doc("b", "Testing style", ["vitest"], 2),
			doc("c", "pnpm workspaces", ["pnpm", "workspace"], 3),
			doc("d", "pnpm scripts", ["pnpm"], 4),
		];
		expect(fastRecall("how do I add a pnpm workspace?", docs, new Set()).map((entry) => entry.path)).toEqual([
			"c",
			"d",
		]);
		expect(fastRecall("how do I add a pnpm workspace?", docs, new Set(["c"])).map((entry) => entry.path)).toEqual([
			"d",
			"a",
		]);
		expect(fastRecall("hello", docs, new Set())).toEqual([]);
	});
});
