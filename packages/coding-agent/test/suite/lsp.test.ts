import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type JsonObject,
	type TranscriptContext,
} from "@diffra-ai/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { createLspExtension } from "../../src/extensions/lsp/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

const SERVER = fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url));
const SOURCE = "function greet() {\n  return 'hi';\n}\n// TODO_ERROR here\ngreet();\n";

describe("lsp", () => {
	const harnesses: Harness[] = [];
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "diffra-lsp-agent-"));
		vi.stubEnv("DIFFRA_CODING_AGENT_DIR", agentDir);
	});
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) {
			await emitSessionShutdownEvent(harness.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	/** A session whose project has the fake server and `a.ts`; `calls` are the model's lsp calls in order. */
	async function setup(options: { trusted?: boolean; enable?: boolean; calls?: JsonObject[] }) {
		if (options.enable !== false) vi.stubEnv("DIFFRA_ENABLE_LSP", "1");
		const harness = await createHarness({ extensionFactories: [createLspExtension()] });
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "a.ts"), SOURCE);
		writeFileSync(
			join(harness.tempDir, ".lsp.json"),
			JSON.stringify({
				typescript: { command: process.execPath, args: [SERVER], settings: { fake: { mode: "test" } } },
			}),
		);
		if (options.trusted !== false) new ProjectTrustStore(agentDir).set(harness.tempDir, true);
		const notices: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
		});
		const requests: TranscriptContext[] = [];
		const calls = [...(options.calls ?? [])];
		harness.setResponses(
			Array.from({ length: calls.length + 2 }, () => (context: TranscriptContext) => {
				requests.push(context);
				const call = calls.shift();
				return call ? fauxAssistantMessage([fauxToolCall("lsp", call)]) : fauxAssistantMessage("done");
			}),
		);
		return { harness, requests, notices };
	}

	const results = (requests: TranscriptContext[]) =>
		requests.slice(1).map((context) => {
			const last = context.messages.at(-1) as { content?: Array<{ text?: string }> };
			return last.content?.[0]?.text ?? "";
		});

	it("answers each operation from the project's server", async () => {
		const t = await setup({
			calls: [
				{ operation: "goToDefinition", filePath: "a.ts", line: 5, character: 1 },
				{ operation: "findReferences", filePath: "a.ts", line: 1, character: 10 },
				{ operation: "hover", filePath: "a.ts", line: 1, character: 10 },
				{ operation: "documentSymbol", filePath: "a.ts" },
				{ operation: "workspaceSymbol", query: "greet" },
				{ operation: "diagnostics", filePath: "a.ts" },
				{ operation: "workspaceDiagnostics" },
				{ operation: "codeActions", filePath: "a.ts", line: 4 },
				{ operation: "goToImplementation", filePath: "a.ts", line: 1 },
			],
		});
		await vi.waitFor(() => expect(t.harness.session.getActiveToolNames()).toContain("lsp"));
		await t.harness.session.prompt("inspect a.ts");
		const [
			definition,
			references,
			hover,
			symbols,
			workspace,
			diagnostics,
			workspaceDiagnostics,
			actions,
			implementations,
		] = results(t.requests);
		const name = process.execPath;
		expect(definition).toBe(`Definitions for a.ts:5:1:\n1. a.ts:1:10 [${name}]`);
		expect(references).toBe(`References for a.ts:1:10:\n1. a.ts:1:10 [${name}]\n2. a.ts:5:3 [${name}]`);
		expect(hover).toBe('Hover for a.ts:1:10:\nfunction greet(): string\nsettings: {"mode":"test"}');
		expect(symbols).toBe(
			`Symbols in a.ts:\n1. Greeter (Class) a.ts:2 [${name}]\n2. hello (Method) a.ts:3 in Greeter [${name}]`,
		);
		expect(workspace).toContain(
			`Found 2 of 2 symbols for "greet":\n1. greet (Function) a.ts:1 [${name}]\n2. Greeter (Class) a.ts:2 [${name}]`,
		);
		expect(workspace).toContain("References to greet:\n1. a.ts:1:10\n2. a.ts:5:3");
		expect(diagnostics).toBe(
			"Diagnostics for a.ts (1 issues):\n1. [ERROR] 4:4 (E1) [fake]: TODO_ERROR is not allowed",
		);
		expect(workspaceDiagnostics).toBe(
			`Workspace diagnostics (1 issues in 1 files):\na.ts [${name}]:\n  [ERROR] 4:4 (E1) [fake]: TODO_ERROR is not allowed`,
		);
		expect(actions).toBe(`Code actions for a.ts:4:1:\n1. Remove TODO_ERROR (quickfix) [preferred] [${name}]`);
		expect(implementations).toBe("No implementations found for a.ts:1:1.");
		expect(getCurrentTools(t.requests[0].messages).map((tool) => tool.name)).toContain("lsp");
	}, 20_000);

	it("walks the call hierarchy and checks parameters", async () => {
		const t = await setup({
			calls: [
				{ operation: "prepareCallHierarchy", filePath: "a.ts", line: 1, character: 10 },
				{ operation: "incomingCalls" },
				{ operation: "workspaceSymbol", query: " " },
				{ operation: "hover", filePath: "a.ts", line: 0 },
			],
		});
		await vi.waitFor(() => expect(t.harness.session.getActiveToolNames()).toContain("lsp"));
		await t.harness.session.prompt("calls");
		const [prepared, incoming, query, line] = results(t.requests);
		expect(prepared).toContain("Call hierarchy items for a.ts:1:10:\n1. greet (Function) a.ts:1");
		expect(prepared).toContain('"serverName"');
		expect(incoming).toBe("callHierarchyItem is required for incomingCalls.");
		expect(query).toBe("query is required for workspaceSymbol.");
		expect(line).toBe("line must be a positive number.");
	}, 20_000);

	it("does not start a repository's servers without explicit trust", async () => {
		const t = await setup({ trusted: false, calls: [{ operation: "hover", filePath: "a.ts", line: 1 }] });
		await t.harness.session.prompt("/lsp");
		expect(t.notices.at(-1)).toContain("skipped: LSP server");
		expect(t.notices.at(-1)).toContain("requires trusted workspace, skipping startup");
		await t.harness.session.prompt("hover");
		expect(results(t.requests)[0]).toBe("No hover information found for a.ts:1:1.");
	});

	it("is off by default", async () => {
		const t = await setup({ enable: false });
		expect(t.harness.session.getActiveToolNames()).not.toContain("lsp");
		await t.harness.session.prompt("/lsp");
		expect(t.notices.at(-1)).toBe(
			"LSP is off. Turn it on with --experimental-lsp, DIFFRA_ENABLE_LSP=1, or tools.lspEnabled in your user settings.",
		);
	});

	it("/lsp lists the servers", async () => {
		const t = await setup({});
		await vi.waitFor(async () => {
			await t.harness.session.prompt("/lsp");
			expect(t.notices.at(-1)).toMatch(/^Server\s+Command\s+Languages\s+Status\n.*typescript\s+ready$/s);
		});
	});
});
