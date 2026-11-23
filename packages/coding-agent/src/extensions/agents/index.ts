/**
 * Subagents as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createAgentsExtension()` to their extension factories.
 *
 * It registers the `agent` tool, listing the agents defined in `.diffra/agents/`, the user's agent
 * directory, and the built-in ones; a stopper so the built-in `task_stop` cancels background agents; the
 * `/agents` and `/tasks` commands, `/tasks` also listing background shell commands; a panel of running
 * background agents; and the `<task-notification>` messages that report finished background agents to the
 * parent agent, with how they and the session's background command notifications are displayed.
 */

import { dirname } from "node:path";
import { Text } from "@diffra-ai/tui";
import type { BackgroundCommand } from "../../core/background-commands.ts";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
} from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import {
	BACKGROUND_COMMAND_NOTIFICATION_TYPE,
	commandLabel,
	describeBackgroundCommand,
} from "../../core/tools/background-tasks.ts";
import { createAgentToolDefinition } from "./agent-tool.ts";
import { type BackgroundAgent, BackgroundAgents, formatNotification } from "./background.ts";
import { SUBAGENT_SCOPE_CHANNEL, type SubagentScopeEvent } from "./call-scopes.ts";
import {
	type AgentDefinition,
	agentDirectories,
	deleteAgent,
	findAgent,
	loadAgents,
	saveAgent,
	validateAgent,
} from "./definitions.ts";

const WIDGET_KEY = "agents";
const NOTIFICATION_TYPE = "task-notification";

/** `details` of a notification message, for its one-line display. */
type NotificationDetails = { id: string; description: string; status: BackgroundAgent["status"] };

/** Create the subagents extension. */
export function createAgentsExtension(): ExtensionFactory {
	return (diffra) => {
		let agents: AgentDefinition[] = loadAgents(agentDirectories(process.cwd(), false)).agents;
		/** Depth of each running `agent` call, by call id. */
		const depths = new Map<string, number>();
		let widgetContext: ExtensionContext | undefined;
		let stopped = false;
		// Redraws the panel every second while agents run, so their elapsed time moves.
		let ticker: ReturnType<typeof setInterval> | undefined;
		const background = new BackgroundAgents({
			getLimit: () =>
				Math.max(
					1,
					Math.floor(diffra.getSettings().agents?.maxParallelAgents ?? SETTINGS_DEFAULTS.agents.maxParallelAgents),
				),
			onChange: () => updatePanel(),
		});

		const registerAgentTool = () =>
			diffra.registerTool(
				createAgentToolDefinition({
					agents: () => agents,
					settings: () => diffra.getSettings(),
					approvalMode: () => diffra.getApprovalMode(),
					depthOf: (toolCallId) => {
						let depth = 0;
						for (const [id, parentDepth] of depths) {
							if (toolCallId.startsWith(`${id}/`)) depth = Math.max(depth, parentDepth);
						}
						return depth + 1;
					},
					enterScope: (callId, agentType, scope, depth) => {
						depths.set(callId, depth);
						emitScope(diffra, { kind: "start", callId, agentType, ...scope });
					},
					exitScope: (callId, agentType, lastMessage) => {
						depths.delete(callId);
						emitScope(diffra, { kind: "end", callId, agentType, lastMessage });
					},
					background,
					notify: (agent) => {
						if (!stopped) notify(diffra, background, agent);
					},
				}),
			);
		registerAgentTool();

		diffra.registerTaskStopper((taskId) => {
			const agent = background.get(taskId);
			if (!agent) return undefined;
			if (!background.stop(agent.id))
				throw new Error(`Background task "${agent.id}" is not running (status: ${agent.status}).`);
			return `Cancellation requested for background agent "${agent.id}". A final task-notification carrying the agent's last result will follow.\nDescription: ${agent.description}`;
		});

		diffra.registerMessageRenderer<NotificationDetails>(NOTIFICATION_TYPE, (message, _options, theme) => {
			const agent = message.details;
			const label = agent ? truncate(agent.description, 40) : "agent";
			const status =
				agent?.status === "failed" ? "failed" : agent?.status === "cancelled" ? "was cancelled" : "completed";
			return new Text(theme.fg("muted", `Background agent "${label}" ${status}.`), 1, 0);
		});

		diffra.registerMessageRenderer<BackgroundCommand>(
			BACKGROUND_COMMAND_NOTIFICATION_TYPE,
			(message, _options, theme) => {
				const command = message.details;
				const text = command
					? `Background command ${describeBackgroundCommand(command)}.`
					: "Background command ended.";
				return new Text(theme.fg("muted", text), 1, 0);
			},
		);

		diffra.registerCommand("agents", {
			description: "Manage subagents for specialized task delegation: /agents create, /agents manage",
			getArgumentCompletions: (prefix) =>
				["create", "manage"]
					.filter((value) => value.startsWith(prefix.trim()))
					.map((value) => ({ value, label: value })),
			handler: async (args, ctx) => {
				reloadAgents(ctx);
				if (args.trim() === "create") await createAgentWizard(ctx);
				else await manageAgents(ctx);
				reloadAgents(ctx);
			},
		});

		diffra.registerCommand("tasks", {
			description: "List background agents and shell commands and their status",
			handler: async (_args, ctx) => {
				const lines = [
					...background.list().map(describeTask),
					...diffra.getBackgroundCommands().map(describeCommand),
				];
				ctx.ui.notify(lines.length === 0 ? "No background tasks." : lines.join("\n"), "info");
			},
		});

		diffra.on("session_start", (event, ctx) => {
			widgetContext = ctx.hasUI ? ctx : undefined;
			if (event.reason !== "startup" && event.reason !== "reload") background.stopAll();
			reloadAgents(ctx);
		});
		// The session is ending: cancel its background agents and stop drawing and reporting them.
		diffra.on("session_shutdown", () => {
			widgetContext = undefined;
			stopped = true;
			background.stopAll();
		});

		function reloadAgents(ctx: ExtensionContext): void {
			const loaded = loadAgents(agentDirectories(ctx.cwd, ctx.isProjectTrusted()));
			agents = loaded.agents;
			for (const error of loaded.errors)
				ctx.ui.notify(`Skipped invalid subagent file ${error.filePath}: ${error.message}`, "warning");
			registerAgentTool();
		}

		function updatePanel(): void {
			const ctx = widgetContext;
			const active = ctx ? background.active() : [];
			if (active.length > 0 && !ticker) {
				ticker = setInterval(updatePanel, 1000);
				ticker.unref();
			} else if (active.length === 0 && ticker) {
				clearInterval(ticker);
				ticker = undefined;
			}
			if (!ctx) return;
			if (active.length === 0) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				return;
			}
			const theme = ctx.ui.theme;
			ctx.ui.setWidget(
				WIDGET_KEY,
				active.map((agent) => {
					const last = agent.progress?.recentToolCalls.at(-1);
					const activity = last ? ` · ${last.name} ${last.summary}` : "";
					const marker = agent.status === "queued" ? theme.fg("muted", "○") : theme.fg("accent", "◐");
					return `${marker} ${theme.fg("accent", agent.agentType)} ${truncate(agent.description, 40)}${theme.fg("muted", `${truncate(activity, 60)} · ${elapsed(agent)}`)}`;
				}),
			);
		}
	};
}

function emitScope(diffra: ExtensionAPI, event: SubagentScopeEvent): void {
	diffra.events.emit(SUBAGENT_SCOPE_CHANNEL, event);
}

/** Report a finished background agent; starts a turn when the parent is idle, follows the current run otherwise. */
function notify(diffra: ExtensionAPI, background: BackgroundAgents, agent: BackgroundAgent): void {
	const remaining = background.active().length;
	const details: NotificationDetails = { id: agent.id, description: agent.description, status: agent.status };
	diffra.sendMessage(
		{ customType: NOTIFICATION_TYPE, content: formatNotification(agent, remaining), display: true, details },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
}

async function manageAgents(ctx: ExtensionCommandContext): Promise<void> {
	const { agents } = loadAgents(agentDirectories(ctx.cwd, ctx.isProjectTrusted()));
	const describe = (agent: AgentDefinition) =>
		`${agent.name} (${agent.level === "builtin" ? "built-in" : agent.level})`;
	if (!ctx.hasUI) {
		ctx.ui.notify(agents.map((agent) => `${describe(agent)}: ${agent.description}`).join("\n"), "info");
		return;
	}
	const labels = agents.map(describe);
	const choice = await ctx.ui.select(`Subagents (using ${agents.length})`, labels);
	const agent = agents[labels.indexOf(choice ?? "")];
	if (!agent) return;
	const actions = agent.level === "builtin" ? ["View", "Back"] : ["View", "Edit", "Delete", "Back"];
	const action = await ctx.ui.select(describe(agent), actions);
	if (action === "View") {
		ctx.ui.notify(
			[
				`Name: ${agent.name}`,
				`File Path: ${agent.filePath ?? "(built-in)"}`,
				`Tools: ${agent.tools?.join(", ") ?? "all"}`,
				`Model: ${agent.model ?? "inherit"}`,
				`Color: ${agent.color ?? "auto"}`,
				`Description: ${agent.description}`,
				"",
				agent.systemPrompt,
			].join("\n"),
			"info",
		);
	} else if (action === "Edit" && agent.filePath) {
		const prompt = await ctx.ui.editor(`System prompt of ${agent.name}`, agent.systemPrompt);
		if (prompt === undefined) return;
		saveAgent(dirname(agent.filePath), { ...agent, systemPrompt: prompt }, true);
		ctx.ui.notify(`Saved ${agent.filePath}`, "info");
	} else if (
		action === "Delete" &&
		(await ctx.ui.confirm("Delete agent", `Are you sure you want to delete agent "${agent.name}"?`))
	) {
		deleteAgent(agent);
		ctx.ui.notify(`Deleted ${agent.name}`, "info");
	}
}

const TOOL_PRESETS: Record<string, string[] | undefined> = {
	"All Tools (Default)": undefined,
	"Read-only": ["read", "grep", "find", "ls", "web_fetch", "web_search"],
	"Read & Edit": ["read", "grep", "find", "ls", "web_fetch", "web_search", "edit", "write"],
	"Read & Edit & Execution": [
		"read",
		"grep",
		"find",
		"ls",
		"web_fetch",
		"web_search",
		"edit",
		"write",
		"bash",
		"powershell",
	],
};

/** Guided creation: location, generated or manual content, tools, color, then save. */
async function createAgentWizard(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/agents create needs an interactive UI.", "error");
		return;
	}
	const dirs = agentDirectories(ctx.cwd, ctx.isProjectTrusted());
	const locations = [...(dirs.project ? ["Project Level (.diffra/agents/)"] : []), "User Level (agent directory)"];
	const location = await ctx.ui.select("Where should the agent be saved?", locations);
	if (!location) return;
	const dir = location.startsWith("Project") && dirs.project ? dirs.project : dirs.user;
	const method = await ctx.ui.select("How do you want to create it?", [
		"Generate with diffra (Recommended)",
		"Manual Creation",
	]);
	if (!method) return;
	let content: { name: string; description: string; systemPrompt: string } | undefined;
	if (method.startsWith("Generate")) {
		const brief = await ctx.ui.input("Describe what this agent should do and when to use it");
		if (!brief?.trim()) return;
		content = await generateAgent(brief, ctx);
		if (!content) return;
	} else {
		const name = await ctx.ui.input("Agent name (letters, numbers, hyphens, underscores)");
		if (!name) return;
		const systemPrompt = await ctx.ui.editor("System prompt", "");
		if (!systemPrompt) return;
		const description = await ctx.ui.input("Description: when should the agent be used?");
		if (!description) return;
		content = { name: name.trim(), description: description.trim(), systemPrompt };
	}
	const toolsChoice = await ctx.ui.select("Which tools may it use?", Object.keys(TOOL_PRESETS));
	if (!toolsChoice) return;
	const color = await ctx.ui.select("Color", ["Automatic", "blue", "green", "purple", "orange", "red", "cyan"]);
	if (!color) return;
	const problems = validateAgent(content);
	if (problems.length > 0) {
		ctx.ui.notify(`Cannot save the agent: ${problems.join(", ")}`, "error");
		return;
	}
	const existing = findAgent(loadAgents(dirs).agents, content.name);
	if (existing && existing.level !== "builtin") {
		const overwrite = await ctx.ui.confirm(
			"Agent exists",
			`Name "${content.name}" already exists at ${existing.level} level. Overwrite?`,
		);
		if (!overwrite) return;
	}
	try {
		const tools = TOOL_PRESETS[toolsChoice];
		const filePath = saveAgent(
			dir,
			{ ...content, ...(tools ? { tools } : {}), ...(color !== "Automatic" ? { color } : {}) },
			true,
		);
		ctx.ui.notify(`Created ${filePath}`, "info");
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

/** Ask the model for a name, description, and system prompt from a short brief (model output: a trust boundary). */
async function generateAgent(
	brief: string,
	ctx: ExtensionCommandContext,
): Promise<{ name: string; description: string; systemPrompt: string } | undefined> {
	if (!ctx.model) {
		ctx.ui.notify("No model is selected.", "error");
		return undefined;
	}
	const response = await ctx.modelRegistry.complete(ctx.model, {
		systemPrompt:
			'You design subagents for a coding agent. Reply with only a JSON object {"name": "...", "description": "...", "systemPrompt": "..."}. The name is 2-50 lowercase letters, digits, and hyphens. The description starts with "Use this agent when" and says when to delegate to it. The system prompt is a complete, specific second-person instruction for the agent.',
		messages: [{ role: "user", content: [{ type: "text", text: brief }], timestamp: Date.now() }],
	});
	const text = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	try {
		const parsed = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "") as Record<string, unknown>;
		if (
			typeof parsed.name !== "string" ||
			typeof parsed.description !== "string" ||
			typeof parsed.systemPrompt !== "string"
		) {
			throw new Error("missing required fields");
		}
		return { name: parsed.name, description: parsed.description, systemPrompt: parsed.systemPrompt };
	} catch {
		ctx.ui.notify("Invalid response from LLM: missing required fields", "error");
		return undefined;
	}
}

function describeTask(agent: BackgroundAgent): string {
	return `${agent.id}  ${agent.status.padEnd(9)}  ${agent.agentType}: ${agent.description} (${elapsed(agent)})`;
}

function describeCommand(command: BackgroundCommand): string {
	return `${command.id}  ${command.status.padEnd(9)}  ${command.shell}: ${commandLabel(command)} (${formatDuration(command.startedAt, command.endedAt)})`;
}

function elapsed(agent: BackgroundAgent): string {
	return formatDuration(agent.startedAt ?? agent.queuedAt, agent.endedAt);
}

function formatDuration(start: number, end: number | undefined): string {
	const seconds = Math.round(((end ?? Date.now()) - start) / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export default createAgentsExtension();
