import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { childApprovalMode } from "../src/extensions/agents/agent-tool.ts";
import { findScope } from "../src/extensions/agents/call-scopes.ts";
import {
	type AgentDefinition,
	findAgent,
	loadAgents,
	parseAgentFile,
	saveAgent,
	validateAgent,
} from "../src/extensions/agents/definitions.ts";

const file = (frontmatter: string, body = "You review code carefully and report findings.") =>
	`---\n${frontmatter}\n---\n\n${body}\n`;

describe("parseAgentFile", () => {
	it("reads frontmatter fields and the body as the system prompt", () => {
		const agent = parseAgentFile(
			file(
				"name: reviewer\ndescription: Reviews code\ntools: read, grep\ndisallowedTools: [mcp__github]\nmodel: fast\napprovalMode: plan\nrunConfig:\n  max_turns: 7\n  max_time_minutes: 3\ncolor: purple\nbackground: false",
			),
			"project",
			"/x/reviewer.md",
		);
		expect(agent).toMatchObject({
			name: "reviewer",
			description: "Reviews code",
			tools: ["read", "grep"],
			disallowedTools: ["mcp__github"],
			model: "fast",
			approvalMode: "plan",
			maxTurns: 7,
			maxTimeMinutes: 3,
			color: "purple",
			background: false,
			systemPrompt: "You review code carefully and report findings.",
		});
	});

	it("lets maxTurns win over runConfig.max_turns and drops invalid optional values", () => {
		const agent = parseAgentFile(
			file("name: a1\ndescription: d\nmaxTurns: 3\nrunConfig:\n  max_turns: 9\ncolor: magenta\nmodel: inherit"),
			"user",
			"/x.md",
		);
		expect(agent.maxTurns).toBe(3);
		expect(agent.color).toBeUndefined();
		expect(agent.model).toBeUndefined();
	});

	it("rejects files with Qwen Code's messages", () => {
		expect(() => parseAgentFile("no frontmatter", "user", "/x.md")).toThrow(
			"Invalid format: missing YAML frontmatter",
		);
		expect(() => parseAgentFile(file("description: d"), "user", "/x.md")).toThrow('Missing "name" in frontmatter');
		expect(() => parseAgentFile(file("name: ab"), "user", "/x.md")).toThrow('Missing "description" in frontmatter');
		expect(() => parseAgentFile(file("name: ab\ndescription: d\napprovalMode: sometimes"), "user", "/x.md")).toThrow(
			'Invalid "approvalMode" value "sometimes". Valid values: plan, default, auto-edit, auto, yolo',
		);
		expect(() => parseAgentFile(file("name: ab\ndescription: d", "short"), "user", "/x.md")).toThrow(
			"System prompt must be at least 10 characters long",
		);
	});
});

describe("validateAgent", () => {
	const valid = { name: "helper", description: "Helps", systemPrompt: "Do helpful things carefully." };
	it("checks names", () => {
		expect(validateAgent(valid)).toEqual([]);
		expect(validateAgent({ ...valid, name: "a" })).toEqual(["Name must be at least 2 characters long"]);
		expect(validateAgent({ ...valid, name: "has space" })).toEqual([
			"Name can only contain letters, numbers, hyphens, and underscores",
		]);
		expect(validateAgent({ ...valid, name: "-lead" })).toEqual(["Name cannot start with a hyphen or underscore"]);
		expect(validateAgent({ ...valid, name: "System" })).toEqual(['"System" is a reserved name and cannot be used']);
	});
});

describe("loadAgents", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it("prefers project over user over built-in agents and reports invalid files", () => {
		const root = mkdtempSync(join(tmpdir(), "diffra-agents-"));
		directories.push(root);
		const project = join(root, "project");
		const user = join(root, "user");
		mkdirSync(project);
		mkdirSync(user);
		writeFileSync(join(project, "explore.md"), file("name: explore\ndescription: project explorer"));
		writeFileSync(join(user, "explore.md"), file("name: Explore\ndescription: user explorer"));
		writeFileSync(join(user, "writer.md"), file("name: writer\ndescription: user writer"));
		writeFileSync(join(user, "broken.md"), "nothing here");
		const { agents, errors } = loadAgents({ project, user });
		expect(findAgent(agents, "EXPLORE")?.description).toBe("project explorer");
		expect(findAgent(agents, "writer")?.level).toBe("user");
		expect(findAgent(agents, "general-purpose")?.level).toBe("builtin");
		expect(errors).toEqual([
			{ filePath: join(user, "broken.md"), message: expect.stringContaining("missing YAML frontmatter") },
		]);
	});

	it("saves a definition that loads back unchanged and refuses to overwrite", () => {
		const root = mkdtempSync(join(tmpdir(), "diffra-agents-"));
		directories.push(root);
		const agent = {
			name: "saver",
			description: "Saves",
			systemPrompt: "Save everything carefully.",
			tools: ["read"],
			color: "cyan",
		};
		const path = saveAgent(root, agent, false);
		expect(parseAgentFile(readFileSync(path, "utf-8"), "user", path)).toMatchObject(agent);
		expect(() => saveAgent(root, agent, false)).toThrow(`Subagent "saver" already exists at ${path}`);
	});
});

describe("subagent scopes and modes", () => {
	it("finds the innermost running subagent and inherits background from ancestors", () => {
		const scopes = new Map([
			["call_1", { background: true, approvalMode: "auto-edit" as const }],
			["call_1/2", { background: false, approvalMode: "plan" as const }],
		]);
		expect(findScope(scopes, "call_1/2/1")).toEqual({ background: true, approvalMode: "plan" });
		expect(findScope(scopes, "call_1/3")).toEqual({ background: true, approvalMode: "auto-edit" });
		expect(findScope(scopes, "call_2/1")).toBeUndefined();
	});

	it("picks the subagent's approval mode like Qwen Code", () => {
		const agent = (approvalMode?: AgentDefinition["approvalMode"]): AgentDefinition => ({
			name: "x",
			description: "x",
			systemPrompt: "x",
			level: "user",
			...(approvalMode ? { approvalMode } : {}),
		});
		expect(childApprovalMode("yolo", agent("plan"), true)).toBe("yolo");
		expect(childApprovalMode("default", agent("yolo"), true)).toBe("yolo");
		expect(childApprovalMode("default", agent("yolo"), false)).toBe("default");
		expect(childApprovalMode("plan", agent(), true)).toBe("plan");
		expect(childApprovalMode("default", agent(), true)).toBe("auto-edit");
		expect(childApprovalMode("default", agent(), false)).toBe("default");
	});
});
