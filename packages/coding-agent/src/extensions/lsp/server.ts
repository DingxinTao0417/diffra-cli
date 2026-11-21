/**
 * One language server process: checked and started before use, initialized with the project folder,
 * kept in sync with the files it is asked about, and shut down with the session.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { LspServerConfig } from "./config.ts";
import { LspConnection } from "./connection.ts";

export type LspServerStatus = "stopped" | "starting" | "ready" | "failed" | "skipped";

/** A diagnostic as servers send it. Server input: fields are checked where used. */
export type LspDiagnostic = {
	range?: { start?: { line?: number; character?: number } };
	severity?: number;
	code?: string | number;
	source?: string;
	message?: string;
};

export const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_000;
/** Servers need a moment after `didOpen` before they answer about the file. */
const OPEN_SETTLE_MS = 200;
const PUSH_DIAGNOSTICS_WAIT_MS = 2_000;
const SOCKET_RETRY_START_MS = 250;
const SOCKET_RETRY_MAX_MS = 1_000;

/** Environment keys `.lsp.json` may not set: they change what runs or how a shell starts. */
const BLOCKED_ENV_KEYS = new Set([
	"PATH",
	"NODE_OPTIONS",
	"BASH_ENV",
	"ENV",
	"ZDOTDIR",
	"PROMPT_COMMAND",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
]);

/** Language ids of common extensions, used when a server's entry maps none. */
const DEFAULT_LANGUAGES: Record<string, string> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "typescriptreact",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "javascriptreact",
	".py": "python",
	".go": "go",
	".rs": "rust",
	".c": "c",
	".h": "c",
	".cc": "cpp",
	".cpp": "cpp",
	".cxx": "cpp",
	".hpp": "cpp",
	".java": "java",
	".cs": "csharp",
	".rb": "ruby",
	".php": "php",
};

/** A language server of the project. */
export class LspServer {
	readonly config: LspServerConfig;
	status: LspServerStatus = "stopped";
	error: string | undefined;
	capabilities: Record<string, unknown> = {};
	/** Diagnostics the server pushed, by document URI. */
	readonly diagnostics = new Map<string, LspDiagnostic[]>();
	private readonly root: string;
	private connection: LspConnection | undefined;
	private child: ChildProcess | undefined;
	private socket: Socket | undefined;
	private starting: Promise<void> | undefined;
	private stopping = false;
	private restarts = 0;
	private readonly documents = new Map<string, { version: number; text: string }>();
	private readonly diagnosticWaiters = new Map<string, Array<() => void>>();

	constructor(config: LspServerConfig, root: string) {
		this.config = config;
		this.root = root;
	}

	/** The language id of `path` when this server serves it. */
	languageOf(path: string): string | undefined {
		const extension = extname(path).toLowerCase();
		const mapped = this.config.extensionToLanguage[extension];
		if (mapped) return mapped;
		const fallback = DEFAULT_LANGUAGES[extension];
		return fallback &&
			this.config.languages.some((language) => fallback === language || fallback === `${language}react`)
			? fallback
			: undefined;
	}

	/** Start once; later calls share the same start. */
	start(): Promise<void> {
		this.starting ??= this.launch().catch((error: unknown) => {
			this.status = "failed";
			this.error = error instanceof Error ? error.message : String(error);
			this.stopProcess();
		});
		return this.starting;
	}

	private async launch(): Promise<void> {
		this.status = "starting";
		this.error = undefined;
		this.stopping = false;
		const command = this.config.command ? this.resolveCommand(this.config.command) : undefined;
		const env = this.environment();
		if (command) await probe(command, env);
		const streams = await this.openStreams(command, env);
		const connection = new LspConnection(streams.input, streams.output, (method, params) =>
			this.answer(method, params),
		);
		this.connection = connection;
		connection.onNotification("textDocument/publishDiagnostics", (params) => this.receiveDiagnostics(params));
		const folder = pathToFileURL(this.config.workspaceFolder).href;
		const result = (await connection.request(
			"initialize",
			{
				processId: process.pid,
				clientInfo: { name: "diffra" },
				rootPath: this.config.workspaceFolder,
				rootUri: folder,
				workspaceFolders: [{ uri: folder, name: basename(this.config.workspaceFolder) }],
				...(this.config.initializationOptions !== undefined
					? { initializationOptions: this.config.initializationOptions }
					: {}),
				capabilities: CLIENT_CAPABILITIES,
			},
			this.config.startupTimeout,
		)) as { capabilities?: unknown } | null;
		this.capabilities =
			result && typeof result.capabilities === "object" && result.capabilities !== null
				? (result.capabilities as Record<string, unknown>)
				: {};
		connection.notify("initialized", {});
		if (this.config.settings !== undefined) {
			connection.notify("workspace/didChangeConfiguration", { settings: this.config.settings });
		}
		this.status = "ready";
	}

	/** Start the process; talk over its stdio, or over the configured socket once it listens. */
	private async openStreams(
		command: string | undefined,
		env: NodeJS.ProcessEnv,
	): Promise<{ input: Readable; output: Writable }> {
		if (command) {
			const child = spawn(command, this.config.args, {
				cwd: this.config.workspaceFolder,
				env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			this.child = child;
			child.stderr.resume();
			child.on("exit", (code) => this.onExit(code));
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", resolveSpawn);
				child.once("error", rejectSpawn);
			});
			if (this.config.transport === "stdio") return { input: child.stdout, output: child.stdin };
		}
		this.socket = await this.connectSocket();
		return { input: this.socket, output: this.socket };
	}

	/** Bare names run from PATH; a relative path must stay inside the project. */
	private resolveCommand(command: string): string {
		if (!/[\\/]/.test(command) || isAbsolute(command)) return command;
		const resolved = resolve(this.root, command);
		const inside = relative(this.root, resolved);
		if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`command path is unsafe: ${command}`);
		return resolved;
	}

	private environment(): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...process.env };
		for (const [key, value] of Object.entries(this.config.env)) {
			if (!BLOCKED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
		}
		return env;
	}

	private async connectSocket(): Promise<Socket> {
		const target = this.config.socket ?? {};
		const deadline = Date.now() + this.config.startupTimeout;
		let delay = SOCKET_RETRY_START_MS;
		while (true) {
			try {
				return await new Promise<Socket>((resolveSocket, rejectSocket) => {
					const socket = target.path
						? connect(target.path)
						: connect({ host: target.host ?? "127.0.0.1", port: target.port ?? 0 });
					socket.once("connect", () => resolveSocket(socket));
					socket.once("error", rejectSocket);
				});
			} catch (error) {
				if (Date.now() + delay > deadline) throw error;
				await sleep(delay);
				delay = Math.min(delay * 2, SOCKET_RETRY_MAX_MS);
			}
		}
	}

	/** Answers to requests servers send to clients. */
	private answer(method: string, params: unknown): unknown {
		switch (method) {
			case "workspace/configuration": {
				const items = (params as { items?: Array<{ section?: string }> } | null)?.items ?? [];
				return items.map((item) => sectionOf(this.config.settings, item.section));
			}
			case "workspace/workspaceFolders": {
				const folder = pathToFileURL(this.config.workspaceFolder).href;
				return [{ uri: folder, name: basename(this.config.workspaceFolder) }];
			}
			default:
				return null;
		}
	}

	private receiveDiagnostics(params: unknown): void {
		const { uri, diagnostics } = (params ?? {}) as { uri?: unknown; diagnostics?: unknown };
		if (typeof uri !== "string" || !Array.isArray(diagnostics)) return;
		this.diagnostics.set(uri, diagnostics as LspDiagnostic[]);
		for (const wake of this.diagnosticWaiters.get(uri) ?? []) wake();
		this.diagnosticWaiters.delete(uri);
	}

	private onExit(code: number | null): void {
		this.connection?.close(new Error(`The language server exited with code ${code}.`));
		this.connection = undefined;
		this.child = undefined;
		if (this.stopping) return;
		this.status = "failed";
		this.error = code === 127 ? `command not found: ${this.config.command}` : `exited with code ${code}`;
		this.documents.clear();
		if (this.config.restartOnCrash && this.restarts < this.config.maxRestarts) {
			this.restarts++;
			this.starting = undefined;
			void this.start();
		}
	}

	/** Open `path` in the server, or send its new text; true when it was opened just now. */
	async sync(path: string): Promise<{ uri: string; opened: boolean }> {
		const uri = pathToFileURL(path).href;
		const text = readFileSync(path, "utf-8");
		const known = this.documents.get(uri);
		const connection = this.requireConnection();
		if (!known) {
			this.documents.set(uri, { version: 1, text });
			connection.notify("textDocument/didOpen", {
				textDocument: { uri, languageId: this.languageOf(path) ?? this.config.languages[0], version: 1, text },
			});
			await sleep(OPEN_SETTLE_MS);
			return { uri, opened: true };
		}
		if (known.text !== text) {
			const version = known.version + 1;
			this.documents.set(uri, { version, text });
			connection.notify("textDocument/didChange", {
				textDocument: { uri, version },
				contentChanges: [{ text }],
			});
		}
		return { uri, opened: false };
	}

	openDocumentCount(): number {
		return this.documents.size;
	}

	request(method: string, params: unknown): Promise<unknown> {
		return this.requireConnection().request(method, params, REQUEST_TIMEOUT_MS);
	}

	/** Pushed diagnostics of `uri`, waiting briefly for the first push after opening it. */
	async pushedDiagnostics(uri: string): Promise<LspDiagnostic[]> {
		if (!this.diagnostics.has(uri)) {
			await new Promise<void>((wake) => {
				const timer = setTimeout(wake, PUSH_DIAGNOSTICS_WAIT_MS);
				const waiters = this.diagnosticWaiters.get(uri) ?? [];
				waiters.push(() => {
					clearTimeout(timer);
					wake();
				});
				this.diagnosticWaiters.set(uri, waiters);
			});
		}
		return this.diagnostics.get(uri) ?? [];
	}

	/** Ask the server to shut down, bounded by its shutdown timeout, then end the process. */
	async stop(): Promise<void> {
		this.stopping = true;
		const connection = this.connection;
		if (connection && this.status === "ready") {
			try {
				await connection.request("shutdown", null, this.config.shutdownTimeout);
				connection.notify("exit", null);
			} catch {
				// The process is ended below either way.
			}
		}
		connection?.close(new Error("The language server was stopped."));
		const child = this.child;
		// Wait for the process to end: on Windows its working directory cannot be removed before.
		const exited =
			child && child.exitCode === null ? new Promise<void>((done) => child.once("exit", () => done())) : undefined;
		this.stopProcess();
		if (exited) await Promise.race([exited, sleep(this.config.shutdownTimeout)]);
		this.status = "stopped";
		this.starting = undefined;
		this.documents.clear();
	}

	private stopProcess(): void {
		this.socket?.destroy();
		this.socket = undefined;
		this.child?.kill();
		this.child = undefined;
		this.connection = undefined;
	}

	private requireConnection(): LspConnection {
		if (!this.connection || this.status !== "ready") throw new Error(`LSP server ${this.config.name} is not ready.`);
		return this.connection;
	}
}

const CLIENT_CAPABILITIES = {
	textDocument: {
		synchronization: { dynamicRegistration: false, didSave: false },
		definition: { linkSupport: true },
		implementation: { linkSupport: true },
		references: {},
		hover: { contentFormat: ["markdown", "plaintext"] },
		documentSymbol: { hierarchicalDocumentSymbolSupport: true },
		callHierarchy: {},
		codeAction: {
			codeActionLiteralSupport: {
				codeActionKind: {
					valueSet: ["quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source"],
				},
			},
		},
		publishDiagnostics: {},
		diagnostic: {},
	},
	workspace: { symbol: {}, configuration: true, workspaceFolders: true, diagnostics: {} },
	window: { workDoneProgress: false },
};

/** Check that the command can be started at all: `<command> --version`. */
function probe(command: string, env: NodeJS.ProcessEnv): Promise<void> {
	return new Promise((resolveProbe, rejectProbe) => {
		const child = spawn(command, ["--version"], { env, stdio: "ignore", windowsHide: true });
		const timer = setTimeout(() => {
			// Still running after the probe time: the command exists.
			child.kill();
			resolveProbe();
		}, PROBE_TIMEOUT_MS);
		child.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			rejectProbe(new Error(error.code === "ENOENT" ? `command not found: ${command}` : error.message));
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (code === 127) rejectProbe(new Error(`command not found: ${command}`));
			else resolveProbe();
		});
	});
}

/** The part of the settings a `workspace/configuration` item asks for. */
function sectionOf(settings: unknown, section: string | undefined): unknown {
	if (!section) return settings ?? null;
	let value: unknown = settings;
	for (const key of section.split(".")) {
		if (typeof value !== "object" || value === null) return null;
		value = (value as Record<string, unknown>)[key];
	}
	return value ?? null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
