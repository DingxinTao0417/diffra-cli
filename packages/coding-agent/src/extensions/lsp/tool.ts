/**
 * The `lsp` tool: code intelligence from the project's language servers. Definitions, references,
 * hover, symbols, implementations, call hierarchy, diagnostics, and code actions. Positions are
 * 1-based in its parameters and output.
 */

import { type Dirent, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Static, Type } from "typebox";
import { StringEnum } from "../../core/extensions/diffra-ai-extension-view.ts";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { LspResponseError } from "./connection.ts";
import type { LspDiagnostic, LspServer } from "./server.ts";

export const LSP_TOOL_NAME = "lsp";

/** Same-host access to the running servers. */
export interface LspToolHost {
	/** Whether LSP is on and its servers were started for this session. */
	enabled(): boolean;
	servers(): readonly LspServer[];
}

const OPERATIONS = [
	"goToDefinition",
	"findReferences",
	"hover",
	"documentSymbol",
	"workspaceSymbol",
	"goToImplementation",
	"prepareCallHierarchy",
	"incomingCalls",
	"outgoingCalls",
	"diagnostics",
	"workspaceDiagnostics",
	"codeActions",
] as const;

type Operation = (typeof OPERATIONS)[number];

const lspSchema = Type.Object({
	operation: StringEnum(OPERATIONS, { description: "What to ask the language server." }),
	filePath: Type.Optional(Type.String({ description: "Absolute or workspace-relative file path." })),
	line: Type.Optional(Type.Number({ description: "1-based line." })),
	character: Type.Optional(Type.Number({ description: "1-based column; defaults to 1." })),
	endLine: Type.Optional(Type.Number({ description: "1-based end line of the range, for codeActions." })),
	endCharacter: Type.Optional(Type.Number({ description: "1-based end column of the range, for codeActions." })),
	includeDeclaration: Type.Optional(Type.Boolean({ description: "findReferences: include the declaration." })),
	query: Type.Optional(Type.String({ description: "workspaceSymbol: the symbol name to search for." })),
	callHierarchyItem: Type.Optional(
		Type.Object(
			{
				name: Type.String(),
				kind: Type.Number(),
				uri: Type.String(),
				range: Type.Unknown(),
				selectionRange: Type.Unknown(),
				detail: Type.Optional(Type.String()),
				data: Type.Optional(Type.Unknown()),
				serverName: Type.Optional(Type.String()),
			},
			{ description: "incomingCalls/outgoingCalls: an item returned by prepareCallHierarchy." },
		),
	),
	serverName: Type.Optional(Type.String({ description: "Ask only this server (as /lsp lists it)." })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of results." })),
	diagnostics: Type.Optional(
		Type.Array(Type.Unknown(), { description: "codeActions: diagnostics the actions should address." }),
	),
	codeActionKinds: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"codeActions: kinds to ask for, such as quickfix, refactor, refactor.extract, source.organizeImports, source.fixAll.",
		}),
	),
});

type LspParams = Static<typeof lspSchema>;

const DESCRIPTION = `Ask the project's language servers about code: where a symbol is defined or implemented, where it is used, its type and documentation, the symbols of a file or the workspace, who calls a function and what it calls, compiler diagnostics, and available code actions.

Prefer it over grep and find for questions about symbols: it understands the language. Lines and columns are 1-based. Put the position on the symbol's name.

Operations: goToDefinition, findReferences, hover, goToImplementation, prepareCallHierarchy, codeActions (filePath and line); documentSymbol, diagnostics (filePath); workspaceSymbol (query); incomingCalls, outgoingCalls (callHierarchyItem from prepareCallHierarchy); workspaceDiagnostics.`;

const DEFAULT_LIMITS: Partial<Record<Operation, number>> = {
	goToDefinition: 20,
	goToImplementation: 20,
	findReferences: 50,
	documentSymbol: 50,
	workspaceSymbol: 20,
	prepareCallHierarchy: 20,
	incomingCalls: 20,
	outgoingCalls: 20,
	workspaceDiagnostics: 50,
	codeActions: 20,
};

/** Servers can be slow to answer about a file they just opened; ask once more after this. */
const EMPTY_RETRY_MS = 2_000;
/** A server answers workspace symbol queries only once it has loaded a project file. */
const WORKSPACE_WARMUP_MS = 1_500;

/** Create the `lsp` tool. */
export function createLspToolDefinition(host: LspToolHost): ToolDefinition<typeof lspSchema> {
	return {
		name: LSP_TOOL_NAME,
		label: "Lsp",
		description: DESCRIPTION,
		parameters: lspSchema,
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!host.enabled()) {
				return text(`LSP ${params.operation} is unavailable (LSP disabled or not initialized).`);
			}
			const problem = validate(params);
			if (problem) throw new Error(problem);
			const path = params.filePath ? resolveToCwd(unescapeShell(params.filePath), ctx.cwd) : undefined;
			const display = (file: string) => relative(ctx.cwd, file) || file;
			const candidates = host
				.servers()
				.filter(
					(server) =>
						(server.status === "ready" || server.status === "starting") &&
						(!params.serverName || server.config.name === params.serverName) &&
						(!path || server.languageOf(path) !== undefined),
				);
			// A server still starting is waited for: its start is shared, not repeated.
			await Promise.all(candidates.map((server) => server.start()));
			const servers = candidates.filter((server) => server.status === "ready");
			const run: Run = { params, path, display, limit: params.limit ?? DEFAULT_LIMITS[params.operation] ?? 0 };
			const errors: string[] = [];
			let empty: string | undefined;
			for (const server of servers) {
				try {
					const outcome = await operate(server, run, servers);
					if (outcome.kind === "found") return text(outcome.text);
					empty ??= outcome.text;
				} catch (error) {
					errors.push(error instanceof Error ? error.message : String(error));
				}
			}
			if (errors.length > 0 && empty === undefined)
				throw new Error(`LSP ${params.operation} failed: ${errors.join("; ")}`);
			return text(empty ?? emptyText(run));
		},
	};
}

type Run = { params: LspParams; path: string | undefined; display: (file: string) => string; limit: number };
type Outcome = { kind: "found" | "empty"; text: string };

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

function validate(params: LspParams): string | undefined {
	const op = params.operation;
	for (const key of ["line", "character", "endLine", "endCharacter"] as const) {
		const value = params[key];
		if (value !== undefined && (!Number.isInteger(value) || value < 1)) return `${key} must be a positive number.`;
	}
	switch (op) {
		case "goToDefinition":
		case "findReferences":
		case "hover":
		case "goToImplementation":
		case "prepareCallHierarchy":
		case "codeActions":
			if (!params.filePath) return `filePath is required for ${op}.`;
			if (params.line === undefined) return `line is required for ${op}.`;
			return undefined;
		case "documentSymbol":
		case "diagnostics":
			return params.filePath ? undefined : `filePath is required for ${op}.`;
		case "workspaceSymbol":
			return params.query?.trim() ? undefined : "query is required for workspaceSymbol.";
		case "incomingCalls":
		case "outgoingCalls":
			return params.callHierarchyItem ? undefined : `callHierarchyItem is required for ${op}.`;
		case "workspaceDiagnostics":
			return undefined;
	}
}

/** Run the operation on one server. */
async function operate(server: LspServer, run: Run, all: readonly LspServer[]): Promise<Outcome> {
	const { params, path } = run;
	const target = path ? `${run.display(path)}:${params.line ?? 1}:${params.character ?? 1}` : "";
	const position = { line: (params.line ?? 1) - 1, character: (params.character ?? 1) - 1 };
	const opened = path ? (await server.sync(path)).opened : false;
	const document = path ? { uri: pathToFileURL(path).href } : undefined;
	/** Asked again once when a file opened just now gave nothing. */
	const again = async (fetch: () => Promise<unknown>) => {
		const first = await fetch();
		if (!opened || !isEmpty(first)) return first;
		await sleep(EMPTY_RETRY_MS);
		return fetch();
	};
	const ask = (method: string, extra: object = {}) =>
		again(() => server.request(method, { textDocument: document, position, ...extra }));
	const name = server.config.name;
	switch (params.operation) {
		case "goToDefinition":
		case "goToImplementation":
		case "findReferences": {
			const method = {
				goToDefinition: "textDocument/definition",
				goToImplementation: "textDocument/implementation",
				findReferences: "textDocument/references",
			}[params.operation];
			const extra =
				params.operation === "findReferences"
					? { context: { includeDeclaration: params.includeDeclaration ?? false } }
					: {};
			const locations = toLocations(await ask(method, extra)).slice(0, run.limit);
			const heading = {
				goToDefinition: "Definitions",
				goToImplementation: "Implementations",
				findReferences: "References",
			}[params.operation];
			if (locations.length === 0) return { kind: "empty", text: `No ${heading.toLowerCase()} found for ${target}.` };
			return {
				kind: "found",
				text: `${heading} for ${target}:\n${locations.map((loc, i) => `${i + 1}. ${formatLocation(loc, run)} [${name}]`).join("\n")}`,
			};
		}
		case "hover": {
			const hover = hoverText(await ask("textDocument/hover"));
			if (!hover) return { kind: "empty", text: `No hover information found for ${target}.` };
			return { kind: "found", text: `Hover for ${target}:\n${hover}` };
		}
		case "documentSymbol": {
			const result = await again(() => server.request("textDocument/documentSymbol", { textDocument: document }));
			const symbols = flattenSymbols(result, document?.uri ?? "").slice(0, run.limit);
			if (symbols.length === 0) return { kind: "empty", text: `No symbols found in ${run.display(path ?? "")}.` };
			return {
				kind: "found",
				text: `Symbols in ${run.display(path ?? "")}:\n${symbols.map((symbol, i) => `${i + 1}. ${formatSymbol(symbol, run)} [${name}]`).join("\n")}`,
			};
		}
		case "workspaceSymbol":
			return workspaceSymbols(server, run);
		case "prepareCallHierarchy": {
			const items = asArray(await ask("textDocument/prepareCallHierarchy")).slice(0, run.limit);
			if (items.length === 0) return { kind: "empty", text: `No call hierarchy items found for ${target}.` };
			const tagged = items.map((item) => ({ ...(item as object), serverName: name }));
			return {
				kind: "found",
				text: `Call hierarchy items for ${target}:\n${tagged.map((item, i) => `${i + 1}. ${formatSymbol(item as SymbolLike, run)} [${name}]`).join("\n")}\n\nPass one of these to incomingCalls or outgoingCalls:\n${JSON.stringify(tagged, null, 2)}`,
			};
		}
		case "incomingCalls":
		case "outgoingCalls": {
			const item = params.callHierarchyItem;
			if (item?.serverName && item.serverName !== name) return { kind: "empty", text: "" };
			const { serverName: _ignored, ...lspItem } = item ?? {};
			const incoming = params.operation === "incomingCalls";
			const calls = asArray(
				await server.request(incoming ? "callHierarchy/incomingCalls" : "callHierarchy/outgoingCalls", {
					item: lspItem,
				}),
			).slice(0, run.limit);
			const label = item?.name ?? "item";
			if (calls.length === 0)
				return { kind: "empty", text: `No ${incoming ? "incoming" : "outgoing"} calls found for ${label}.` };
			const lines = calls.map((call, i) => {
				const other = (call as { from?: SymbolLike; to?: SymbolLike })[incoming ? "from" : "to"];
				return `${i + 1}. ${other ? formatSymbol(other, run) : "(unknown)"} [${name}]`;
			});
			return {
				kind: "found",
				text: `${incoming ? "Incoming" : "Outgoing"} calls for ${label}:\n${lines.join("\n")}`,
			};
		}
		case "diagnostics": {
			const diagnostics = await fileDiagnostics(server, document?.uri ?? "");
			const file = run.display(path ?? "");
			if (diagnostics.length === 0) return { kind: "empty", text: `No diagnostics found for ${file}.` };
			return {
				kind: "found",
				text: `Diagnostics for ${file} (${diagnostics.length} issues):\n${diagnostics.map((d, i) => `${i + 1}. ${formatDiagnostic(d)}`).join("\n")}`,
			};
		}
		case "workspaceDiagnostics":
			return workspaceDiagnostics(all, run);
		case "codeActions": {
			const end = {
				line: (params.endLine ?? params.line ?? 1) - 1,
				character: (params.endCharacter ?? params.character ?? 1) - 1,
			};
			const actions = asArray(
				await server.request("textDocument/codeAction", {
					textDocument: document,
					range: { start: position, end },
					context: {
						diagnostics: params.diagnostics ?? [],
						...(params.codeActionKinds ? { only: params.codeActionKinds } : {}),
					},
				}),
			).slice(0, run.limit);
			if (actions.length === 0) return { kind: "empty", text: `No code actions found for ${target}.` };
			const lines = actions.map((action, i) => {
				const { title, kind, isPreferred } = action as { title?: string; kind?: string; isPreferred?: boolean };
				return `${i + 1}. ${title ?? "(untitled)"}${kind ? ` (${kind})` : ""}${isPreferred ? " [preferred]" : ""} [${name}]`;
			});
			return { kind: "found", text: `Code actions for ${target}:\n${lines.join("\n")}` };
		}
	}
}

/** Symbols matching the query, and the references of the best match. */
async function workspaceSymbols(server: LspServer, run: Run): Promise<Outcome> {
	const query = run.params.query?.trim() ?? "";
	if (server.openDocumentCount() === 0) {
		const file = findProjectFile(server);
		if (file) {
			await server.sync(file);
			await sleep(WORKSPACE_WARMUP_MS);
		}
	}
	const all = flattenSymbols(await server.request("workspace/symbol", { query }), "");
	const symbols = all.slice(0, run.limit);
	if (symbols.length === 0) return { kind: "empty", text: `No symbols found for "${query}".` };
	const lines = symbols.map((symbol, i) => `${i + 1}. ${formatSymbol(symbol, run)} [${server.config.name}]`);
	let references = "";
	const top = symbols[0];
	const at = top.selectionRange?.start ?? top.range?.start ?? top.location?.range?.start;
	const uri = top.uri ?? top.location?.uri;
	if (uri && at) {
		try {
			const found = toLocations(
				await server.request("textDocument/references", {
					textDocument: { uri },
					position: at,
					context: { includeDeclaration: false },
				}),
			).slice(0, DEFAULT_LIMITS.findReferences);
			if (found.length > 0) {
				references = `\n\nReferences to ${top.name}:\n${found.map((loc, i) => `${i + 1}. ${formatLocation(loc, run)}`).join("\n")}`;
			}
		} catch {
			// References are extra; the symbols stand on their own.
		}
	}
	return {
		kind: "found",
		text: `Found ${symbols.length} of ${all.length} symbols for "${query}":\n${lines.join("\n")}${references}`,
	};
}

/** Pulled diagnostics where the server supports them, else what it pushed. */
async function fileDiagnostics(server: LspServer, uri: string): Promise<LspDiagnostic[]> {
	if (server.capabilities.diagnosticProvider) {
		try {
			const report = (await server.request("textDocument/diagnostic", { textDocument: { uri } })) as {
				items?: unknown;
			} | null;
			if (Array.isArray(report?.items)) return report.items as LspDiagnostic[];
		} catch (error) {
			// -32601: the server announced pull diagnostics but does not answer them; use the pushed ones.
			if (!(error instanceof LspResponseError && error.code === -32601)) throw error;
		}
	}
	return server.pushedDiagnostics(uri);
}

async function workspaceDiagnostics(servers: readonly LspServer[], run: Run): Promise<Outcome> {
	const byFile: Array<{ file: string; server: string; diagnostics: LspDiagnostic[] }> = [];
	for (const server of servers) {
		const provider = server.capabilities.diagnosticProvider as { workspaceDiagnostics?: boolean } | undefined;
		let reports: Array<{ uri: string; items: LspDiagnostic[] }> = [];
		if (provider?.workspaceDiagnostics) {
			const result = (await server.request("workspace/diagnostic", { previousResultIds: [] })) as {
				items?: unknown;
			} | null;
			reports = (Array.isArray(result?.items) ? result.items : []).flatMap((report) => {
				const { uri, items } = report as { uri?: unknown; items?: unknown };
				return typeof uri === "string" && Array.isArray(items) ? [{ uri, items: items as LspDiagnostic[] }] : [];
			});
		} else {
			reports = [...server.diagnostics].map(([uri, items]) => ({ uri, items }));
		}
		for (const report of reports) {
			if (report.items.length > 0) {
				byFile.push({
					file: run.display(uriToPath(report.uri)),
					server: server.config.name,
					diagnostics: report.items,
				});
			}
		}
	}
	let remaining = run.limit;
	const blocks: string[] = [];
	let total = 0;
	for (const entry of byFile) {
		total += entry.diagnostics.length;
		if (remaining <= 0) continue;
		const shown = entry.diagnostics.slice(0, remaining);
		remaining -= shown.length;
		blocks.push(`${entry.file} [${entry.server}]:\n${shown.map((d) => `  ${formatDiagnostic(d)}`).join("\n")}`);
	}
	if (total === 0) return { kind: "empty", text: "No diagnostics found in the workspace." };
	return {
		kind: "found",
		text: `Workspace diagnostics (${total} issues in ${byFile.length} files):\n${blocks.join("\n")}`,
	};
}

type Range = { start?: { line?: number; character?: number } };
type SymbolLike = {
	name?: string;
	kind?: number;
	containerName?: string;
	uri?: string;
	range?: Range;
	selectionRange?: Range;
	location?: { uri?: string; range?: Range };
};

/** Location, Location[], or LocationLink[] as `{ uri, range }`. */
function toLocations(result: unknown): Array<{ uri: string; range?: Range }> {
	return asArray(result).flatMap((entry) => {
		const value = entry as { uri?: unknown; range?: Range; targetUri?: unknown; targetSelectionRange?: Range };
		if (typeof value.uri === "string") return [{ uri: value.uri, range: value.range }];
		if (typeof value.targetUri === "string") return [{ uri: value.targetUri, range: value.targetSelectionRange }];
		return [];
	});
}

/** DocumentSymbol trees flattened with their container, or SymbolInformation as they are. */
function flattenSymbols(result: unknown, uri: string): SymbolLike[] {
	const out: SymbolLike[] = [];
	const walk = (symbols: unknown[], container: string | undefined) => {
		for (const raw of symbols) {
			const symbol = raw as SymbolLike & { children?: unknown };
			out.push({
				...symbol,
				...(symbol.location ? {} : { uri }),
				...(container && !symbol.containerName ? { containerName: container } : {}),
			});
			if (Array.isArray(symbol.children)) walk(symbol.children, symbol.name);
		}
	};
	walk(asArray(result), undefined);
	return out;
}

function formatLocation(location: { uri: string; range?: Range }, run: Run): string {
	const start = location.range?.start;
	return `${run.display(uriToPath(location.uri))}:${(start?.line ?? 0) + 1}:${(start?.character ?? 0) + 1}`;
}

function formatSymbol(symbol: SymbolLike, run: Run): string {
	const uri = symbol.location?.uri ?? symbol.uri ?? "";
	const start = symbol.selectionRange?.start ?? symbol.location?.range?.start ?? symbol.range?.start;
	const where = uri ? ` ${run.display(uriToPath(uri))}:${(start?.line ?? 0) + 1}` : "";
	return `${symbol.name ?? "(anonymous)"} (${SYMBOL_KINDS[symbol.kind ?? 0] ?? "Unknown"})${where}${symbol.containerName ? ` in ${symbol.containerName}` : ""}`;
}

function formatDiagnostic(diagnostic: LspDiagnostic): string {
	const start = diagnostic.range?.start;
	const code = diagnostic.code !== undefined ? ` (${diagnostic.code})` : "";
	const source = diagnostic.source ? ` [${diagnostic.source}]` : "";
	return `[${SEVERITIES[diagnostic.severity ?? 1] ?? "ERROR"}] ${(start?.line ?? 0) + 1}:${(start?.character ?? 0) + 1}${code}${source}: ${diagnostic.message ?? ""}`;
}

/** MarkupContent, MarkedString, or a list of them, as text. */
function hoverText(result: unknown): string {
	const contents = (result as { contents?: unknown } | null)?.contents;
	const part = (value: unknown): string =>
		typeof value === "string"
			? value
			: typeof (value as { value?: unknown })?.value === "string"
				? (value as { value: string }).value
				: "";
	return (Array.isArray(contents) ? contents.map(part) : [part(contents)]).filter(Boolean).join("\n\n").trim();
}

function emptyText(run: Run): string {
	const target = run.path ? `${run.display(run.path)}:${run.params.line ?? 1}:${run.params.character ?? 1}` : "";
	switch (run.params.operation) {
		case "goToDefinition":
			return `No definitions found for ${target}.`;
		case "goToImplementation":
			return `No implementations found for ${target}.`;
		case "findReferences":
			return `No references found for ${target}.`;
		case "hover":
			return `No hover information found for ${target}.`;
		case "prepareCallHierarchy":
			return `No call hierarchy items found for ${target}.`;
		case "diagnostics":
			return `No diagnostics found for ${run.display(run.path ?? "")}.`;
		case "workspaceDiagnostics":
			return "No diagnostics found in the workspace.";
		case "workspaceSymbol":
			return `No symbols found for "${run.params.query?.trim() ?? ""}".`;
		default:
			return `No results found for ${run.params.operation}.`;
	}
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
}

/** No result: nothing, an empty list, or a hover without text. */
function isEmpty(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	if (Array.isArray(value)) return value.length === 0;
	return typeof value === "object" && "contents" in value && hoverText(value) === "";
}

function uriToPath(uri: string): string {
	return uri.startsWith("file:") ? fileURLToPath(uri) : uri;
}

/** Undo shell escaping the model may copy from a terminal (`my\\ file.ts`). */
function unescapeShell(path: string): string {
	return process.platform === "win32" ? path : path.replace(/\\(.)/g, "$1");
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", "out", "target", "vendor"]);
const PROJECT_FILE_DEPTH = 3;

/** A file the server serves, near the top of its workspace folder, to load the project. */
function findProjectFile(server: LspServer): string | undefined {
	let level = [server.config.workspaceFolder];
	for (let depth = 0; depth <= PROJECT_FILE_DEPTH && level.length > 0; depth++) {
		const next: string[] = [];
		for (const dir of level) {
			let entries: Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				const full = join(dir, entry.name);
				if (entry.isFile() && server.languageOf(full)) return full;
				if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name))
					next.push(full);
			}
		}
		level = next;
	}
	return undefined;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const SEVERITIES: Record<number, string> = { 1: "ERROR", 2: "WARNING", 3: "INFORMATION", 4: "HINT" };

const SYMBOL_KINDS: Record<number, string> = {
	1: "File",
	2: "Module",
	3: "Namespace",
	4: "Package",
	5: "Class",
	6: "Method",
	7: "Property",
	8: "Field",
	9: "Constructor",
	10: "Enum",
	11: "Interface",
	12: "Function",
	13: "Variable",
	14: "Constant",
	15: "String",
	16: "Number",
	17: "Boolean",
	18: "Array",
	19: "Object",
	20: "Key",
	21: "Null",
	22: "EnumMember",
	23: "Struct",
	24: "Event",
	25: "Operator",
	26: "TypeParameter",
};
