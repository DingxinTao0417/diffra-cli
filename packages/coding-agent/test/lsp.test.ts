import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { loadLspConfig } from "../src/extensions/lsp/config.ts";
import { LspConnection, LspResponseError } from "../src/extensions/lsp/connection.ts";

describe(".lsp.json", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const project = (config: unknown) => {
		const dir = mkdtempSync(join(tmpdir(), "diffra-lsp-config-"));
		directories.push(dir);
		writeFileSync(join(dir, ".lsp.json"), typeof config === "string" ? config : JSON.stringify(config));
		return dir;
	};

	it("reads one server per language with defaults and normalized extensions", () => {
		const root = project({
			typescript: {
				command: "typescript-language-server",
				args: ["--stdio"],
				extensionToLanguage: { ts: "typescript", ".TSX": "typescriptreact" },
				settings: { a: 1 },
			},
		});
		const loaded = loadLspConfig(root);
		expect(loaded).toEqual({
			kind: "loaded",
			warnings: [],
			servers: [
				{
					name: "typescript-language-server",
					languages: ["typescript"],
					command: "typescript-language-server",
					args: ["--stdio"],
					transport: "stdio",
					env: {},
					settings: { a: 1 },
					extensionToLanguage: { ".ts": "typescript", ".tsx": "typescriptreact" },
					workspaceFolder: root,
					startupTimeout: 10_000,
					shutdownTimeout: 5_000,
					restartOnCrash: false,
					maxRestarts: 3,
				},
			],
		});
	});

	it("skips entries without a way to start and folders outside the project, and rejects malformed files", () => {
		const root = project({
			go: {},
			rust: { transport: "tcp" },
			python: { command: "pylsp", workspaceFolder: "../elsewhere" },
		});
		const loaded = loadLspConfig(root);
		expect(loaded).toEqual({
			kind: "loaded",
			servers: [],
			warnings: [
				'LSP server "go" skipped: command is required for the stdio transport.',
				'LSP server "rust" skipped: socket with a port or path is required for the tcp transport.',
				'LSP server "python" skipped: workspaceFolder must be inside the project.',
			],
		});
		expect(loadLspConfig(project("[1]")).kind).toBe("error");
		expect(loadLspConfig(project({ go: "gopls" }))).toMatchObject({
			kind: "error",
			message: expect.stringContaining('entry "go" must be an object'),
		});
		expect(loadLspConfig(project("{"))).toMatchObject({ kind: "error" });
	});
});

describe("LSP connection", () => {
	it("reads framed messages split across chunks, answers server requests, and reports errors", async () => {
		const fromServer = new PassThrough();
		const toServer = new PassThrough();
		const written: string[] = [];
		toServer.on("data", (chunk: Buffer) => written.push(chunk.toString("utf-8")));
		const connection = new LspConnection(fromServer, toServer, (method) =>
			method === "workspace/configuration" ? [42] : undefined,
		);
		const frame = (message: object) => {
			const body = JSON.stringify({ jsonrpc: "2.0", ...message });
			return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
		};
		const result = connection.request("textDocument/hover", {}, 1000);
		const reply = frame({ id: 1, result: { contents: "héllo" } });
		fromServer.write(reply.slice(0, 10));
		fromServer.write(reply.slice(10));
		expect(await result).toEqual({ contents: "héllo" });

		const failing = connection.request("x", {}, 1000);
		fromServer.write(frame({ id: 2, error: { code: -32601, message: "nope" } }));
		await expect(failing).rejects.toEqual(new LspResponseError("nope", -32601));

		fromServer.write(frame({ id: 7, method: "workspace/configuration", params: { items: [{}] } }));
		await new Promise((resolve) => setImmediate(resolve));
		expect(written.at(-1)).toContain('"id":7,"result":[42]');

		await expect(connection.request("slow", {}, 10)).rejects.toThrow("slow timed out after 10 ms.");
		const pending = connection.request("never", {}, 1000);
		connection.close(new Error("closed"));
		await expect(pending).rejects.toThrow("closed");
	});
});
