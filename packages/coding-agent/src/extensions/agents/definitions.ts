/**
 * Subagent definitions: Markdown files with YAML frontmatter in `.diffra/agents/` (project) and
 * `<agent dir>/agents/` (user), plus the built-in agents. The frontmatter configures the agent and the
 * body is its system prompt.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { type ApprovalMode, isApprovalMode } from "../../core/approval-mode.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { BUILTIN_AGENTS } from "./builtin-agents.ts";

export type AgentLevel = "project" | "user" | "builtin";

/** A subagent ready to run. */
export interface AgentDefinition {
	name: string;
	description: string;
	systemPrompt: string;
	/** Tools the agent may use; undefined inherits every tool the parent can call. */
	tools?: string[];
	/** Tools removed after `tools` is applied. */
	disallowedTools?: string[];
	/** `inherit` (default), `fast`, or `provider/model-id`. */
	model?: string;
	approvalMode?: ApprovalMode;
	/** Turn limit; none by default. */
	maxTurns?: number;
	/** Time limit in minutes; none by default. */
	maxTimeMinutes?: number;
	color?: string;
	/** Whether calls run in the background unless `run_in_background` says otherwise. */
	background?: boolean;
	level: AgentLevel;
	/** Undefined for built-in agents. */
	filePath?: string;
}

/** A definition file that could not be loaded, with the reason. */
export interface AgentLoadError {
	filePath: string;
	message: string;
}

const COLORS = new Set(["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]);
const RESERVED_NAMES = new Set(["self", "system", "user", "model", "tool", "config", "default", "main"]);

/** Directories definitions load from; `project` is undefined when the project is not trusted. */
export function agentDirectories(cwd: string, projectTrusted: boolean): { project?: string; user: string } {
	return {
		...(projectTrusted ? { project: join(cwd, CONFIG_DIR_NAME, "agents") } : {}),
		user: join(getAgentDir(), "agents"),
	};
}

/**
 * Every available agent, project first, then user, then built-in; a name defined at a higher level
 * hides the same name below it (compared case-insensitively). Files that fail to load are reported.
 */
export function loadAgents(dirs: { project?: string; user: string }): {
	agents: AgentDefinition[];
	errors: AgentLoadError[];
} {
	const errors: AgentLoadError[] = [];
	const levels: Array<[AgentLevel, readonly AgentDefinition[]]> = [
		["project", dirs.project ? loadDirectory(dirs.project, "project", errors) : []],
		["user", loadDirectory(dirs.user, "user", errors)],
		["builtin", BUILTIN_AGENTS],
	];
	const byName = new Map<string, AgentDefinition>();
	for (const [, agents] of levels) {
		for (const agent of agents) {
			const key = agent.name.toLowerCase();
			if (!byName.has(key)) byName.set(key, agent);
		}
	}
	return { agents: [...byName.values()], errors };
}

/** Find an agent by name, case-insensitively. */
export function findAgent(agents: readonly AgentDefinition[], name: string): AgentDefinition | undefined {
	const key = name.toLowerCase();
	return agents.find((agent) => agent.name.toLowerCase() === key);
}

function loadDirectory(dir: string, level: "project" | "user", errors: AgentLoadError[]): AgentDefinition[] {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
	const agents: AgentDefinition[] = [];
	for (const entry of readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.sort()) {
		const filePath = join(dir, entry);
		try {
			agents.push(parseAgentFile(readFileSync(filePath, "utf-8"), level, filePath));
		} catch (error) {
			errors.push({ filePath, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return agents;
}

/** Parse and validate a definition file (a trust boundary: user-written files). Throws on invalid files. */
export function parseAgentFile(content: string, level: "project" | "user", filePath: string): AgentDefinition {
	const normalized = content.replace(/\r\n?/g, "\n");
	if (!/^(﻿)?---\n[\s\S]*?\n---(\n|$)/.test(normalized)) {
		throw new Error("Failed to parse subagent file: Invalid format: missing YAML frontmatter");
	}
	let parsed: { frontmatter: Record<string, unknown>; body: string };
	try {
		parsed = parseFrontmatter(normalized);
	} catch (error) {
		throw new Error(`Failed to parse subagent file: ${error instanceof Error ? error.message : String(error)}`);
	}
	const fm = parsed.frontmatter;
	const name = fm.name === undefined || fm.name === null ? "" : String(fm.name).trim();
	if (!name) throw new Error('Failed to parse subagent file: Missing "name" in frontmatter');
	const description = fm.description === undefined || fm.description === null ? "" : String(fm.description).trim();
	if (!description) throw new Error('Failed to parse subagent file: Missing "description" in frontmatter');

	let approvalMode: ApprovalMode | undefined;
	if (fm.approvalMode !== undefined) {
		if (typeof fm.approvalMode !== "string") {
			throw new Error(
				`Failed to parse subagent file: Invalid "approvalMode" value: expected a string, got ${typeof fm.approvalMode}. Valid values: plan, default, auto-edit, auto, yolo`,
			);
		}
		if (!isApprovalMode(fm.approvalMode)) {
			throw new Error(
				`Failed to parse subagent file: Invalid "approvalMode" value "${fm.approvalMode}". Valid values: plan, default, auto-edit, auto, yolo`,
			);
		}
		approvalMode = fm.approvalMode;
	}
	const runConfig =
		typeof fm.runConfig === "object" && fm.runConfig !== null ? (fm.runConfig as Record<string, unknown>) : {};
	const maxTurns = positiveInteger(fm.maxTurns) ?? positiveInteger(runConfig.max_turns);
	const maxTimeMinutes =
		typeof runConfig.max_time_minutes === "number" && runConfig.max_time_minutes > 0
			? runConfig.max_time_minutes
			: undefined;
	const color = typeof fm.color === "string" && COLORS.has(fm.color) ? fm.color : undefined;
	const background =
		fm.background === true || fm.background === "true"
			? true
			: fm.background === false || fm.background === "false"
				? false
				: undefined;
	const model =
		typeof fm.model === "string" && fm.model.trim() && fm.model.trim() !== "inherit" ? fm.model.trim() : undefined;

	const definition: AgentDefinition = {
		name,
		description,
		systemPrompt: parsed.body.trim(),
		...optional("tools", toolList(fm.tools)),
		...optional("disallowedTools", toolList(fm.disallowedTools)),
		...optional("model", model),
		...optional("approvalMode", approvalMode),
		...optional("maxTurns", maxTurns),
		...optional("maxTimeMinutes", maxTimeMinutes),
		...optional("color", color),
		...optional("background", background),
		level,
		filePath,
	};
	const problems = validateAgent(definition);
	if (problems.length > 0) throw new Error(`Validation failed: ${problems.join(", ")}`);
	return definition;
}

/** The problems that make a definition unusable; empty when it is valid. */
export function validateAgent(
	agent: Pick<AgentDefinition, "name" | "description" | "systemPrompt" | "tools">,
): string[] {
	const problems: string[] = [];
	const name = agent.name.trim();
	if (!name) problems.push("Name is required and cannot be empty");
	else if (name.length < 2) problems.push("Name must be at least 2 characters long");
	else if (name.length > 50) problems.push("Name must be 50 characters or less");
	else if (!/^[\p{L}\p{N}_-]+$/u.test(name))
		problems.push("Name can only contain letters, numbers, hyphens, and underscores");
	else if (/^[-_]/.test(name)) problems.push("Name cannot start with a hyphen or underscore");
	else if (/[-_]$/.test(name)) problems.push("Name cannot end with a hyphen or underscore");
	else if (RESERVED_NAMES.has(name.toLowerCase())) problems.push(`"${name}" is a reserved name and cannot be used`);
	if (!agent.description.trim()) problems.push("Description is required and cannot be empty");
	const prompt = agent.systemPrompt.trim();
	if (!prompt) problems.push("System prompt is required and cannot be empty");
	else if (prompt.length < 10) problems.push("System prompt must be at least 10 characters long");
	if (agent.tools?.some((tool) => !tool.trim())) problems.push("Tool name cannot be empty");
	return problems;
}

/** The file content of a definition: frontmatter in a fixed key order, then the prompt. */
export function serializeAgent(agent: Omit<AgentDefinition, "level" | "filePath">): string {
	const frontmatter: Record<string, unknown> = { name: agent.name, description: agent.description };
	if (agent.tools) frontmatter.tools = agent.tools;
	if (agent.disallowedTools) frontmatter.disallowedTools = agent.disallowedTools;
	if (agent.model) frontmatter.model = agent.model;
	if (agent.maxTimeMinutes !== undefined) frontmatter.runConfig = { max_time_minutes: agent.maxTimeMinutes };
	if (agent.color) frontmatter.color = agent.color;
	if (agent.approvalMode) frontmatter.approvalMode = agent.approvalMode;
	if (agent.background !== undefined) frontmatter.background = agent.background;
	if (agent.maxTurns !== undefined) frontmatter.maxTurns = agent.maxTurns;
	return `---\n${stringify(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n\n${agent.systemPrompt.trim()}\n`;
}

/** Write a new definition file; refuses to replace an existing one unless `overwrite` is set. */
export function saveAgent(dir: string, agent: Omit<AgentDefinition, "level" | "filePath">, overwrite: boolean): string {
	const problems = validateAgent(agent);
	if (problems.length > 0) throw new Error(`Validation failed: ${problems.join(", ")}`);
	const filePath = join(dir, `${agent.name}.md`);
	if (existsSync(filePath) && !overwrite) throw new Error(`Subagent "${agent.name}" already exists at ${filePath}`);
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, serializeAgent(agent));
	} catch (error) {
		throw new Error(`Failed to write subagent file: ${error instanceof Error ? error.message : String(error)}`);
	}
	return filePath;
}

/** Delete a project or user definition file. */
export function deleteAgent(agent: AgentDefinition): void {
	if (!agent.filePath) throw new Error(`Built-in agent "${agent.name}" cannot be deleted`);
	unlinkSync(agent.filePath);
}

/** `tools: read, bash` and `tools: [read, bash]` are both valid; other values are ignored. */
function toolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
	if (!raw) return undefined;
	const tools = raw.filter((item): item is string => typeof item === "string").map((item) => item.trim());
	// An empty list inherits every tool, like an omitted one.
	return tools.length > 0 ? tools : undefined;
}

function positiveInteger(value: unknown): number | undefined {
	const number = typeof value === "string" ? Number(value) : value;
	return typeof number === "number" && Number.isInteger(number) && number > 0 ? number : undefined;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}
