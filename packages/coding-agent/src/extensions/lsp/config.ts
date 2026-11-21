/**
 * Language server configuration from the project's `.lsp.json`: one entry per language, with the
 * command to run, how to reach it, and which file extensions it serves. Nothing is detected or bundled.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** A server to start. A type alias so it is JSON data. */
export type LspServerConfig = {
	name: string;
	languages: string[];
	command?: string;
	args: string[];
	transport: "stdio" | "tcp" | "socket";
	socket?: { host?: string; port?: number; path?: string };
	env: Record<string, string>;
	initializationOptions?: unknown;
	settings?: unknown;
	/** Lower-case extension with its dot, to language id. */
	extensionToLanguage: Record<string, string>;
	workspaceFolder: string;
	startupTimeout: number;
	shutdownTimeout: number;
	restartOnCrash: boolean;
	maxRestarts: number;
};

/** What `.lsp.json` yields: servers and warnings about entries that were left out. */
export type LspConfigLoad =
	| { kind: "loaded"; servers: LspServerConfig[]; warnings: string[] }
	| { kind: "error"; message: string };

export const LSP_CONFIG_FILE = ".lsp.json";

const DEFAULTS = { startupTimeout: 10_000, shutdownTimeout: 5_000, maxRestarts: 3 };

/** Read `<root>/.lsp.json`; no file means no servers. */
export function loadLspConfig(root: string): LspConfigLoad {
	const path = join(root, LSP_CONFIG_FILE);
	if (!existsSync(path)) return { kind: "loaded", servers: [], warnings: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		return { kind: "error", message: `${path}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!isRecord(parsed)) return { kind: "error", message: `${path}: expected an object of language entries.` };
	const servers: LspServerConfig[] = [];
	const warnings: string[] = [];
	for (const [language, spec] of Object.entries(parsed)) {
		if (!isRecord(spec)) return { kind: "error", message: `${path}: entry "${language}" must be an object.` };
		const built = buildServer(language, spec, root);
		if (typeof built === "string") warnings.push(`LSP server "${language}" skipped: ${built}`);
		else servers.push(built);
	}
	return { kind: "loaded", servers, warnings };
}

/** One entry of the file, checked; a string says why it was left out. */
function buildServer(language: string, spec: Record<string, unknown>, root: string): LspServerConfig | string {
	const transport = spec.transport === "tcp" || spec.transport === "socket" ? spec.transport : "stdio";
	const command = typeof spec.command === "string" && spec.command.trim() !== "" ? spec.command : undefined;
	const socket = isRecord(spec.socket)
		? {
				...(typeof spec.socket.host === "string" ? { host: spec.socket.host } : {}),
				...(typeof spec.socket.port === "number" ? { port: spec.socket.port } : {}),
				...(typeof spec.socket.path === "string" ? { path: spec.socket.path } : {}),
			}
		: undefined;
	if (transport === "stdio" && !command) return "command is required for the stdio transport.";
	if (transport !== "stdio" && (!socket || (socket.port === undefined && socket.path === undefined))) {
		return `socket with a port or path is required for the ${transport} transport.`;
	}
	const workspaceFolder = typeof spec.workspaceFolder === "string" ? resolve(root, spec.workspaceFolder) : root;
	const inside = relative(root, workspaceFolder);
	if (inside.startsWith("..") || isAbsolute(inside)) return "workspaceFolder must be inside the project.";
	const extensionToLanguage: Record<string, string> = {};
	if (isRecord(spec.extensionToLanguage)) {
		for (const [extension, id] of Object.entries(spec.extensionToLanguage)) {
			if (typeof id !== "string") continue;
			const normalized = extension.toLowerCase();
			extensionToLanguage[normalized.startsWith(".") ? normalized : `.${normalized}`] = id;
		}
	}
	return {
		name: command ?? language,
		languages: [language],
		...(command ? { command } : {}),
		args: Array.isArray(spec.args) ? spec.args.filter((arg): arg is string => typeof arg === "string") : [],
		transport,
		...(socket ? { socket } : {}),
		env: isRecord(spec.env)
			? Object.fromEntries(
					Object.entries(spec.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
				)
			: {},
		...(spec.initializationOptions !== undefined ? { initializationOptions: spec.initializationOptions } : {}),
		...(spec.settings !== undefined ? { settings: spec.settings } : {}),
		extensionToLanguage,
		workspaceFolder,
		startupTimeout: positive(spec.startupTimeout, DEFAULTS.startupTimeout),
		shutdownTimeout: positive(spec.shutdownTimeout, DEFAULTS.shutdownTimeout),
		restartOnCrash: spec.restartOnCrash === true,
		maxRestarts: positive(spec.maxRestarts, DEFAULTS.maxRestarts),
	};
}

// `.lsp.json` is repository content: every field is checked before use.
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positive(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
