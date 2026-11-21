import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, type TranscriptContext } from "@diffra-ai/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebFetchExtension } from "../../src/extensions/web-fetch/index.ts";
import { createHarness, getToolResult, type Harness } from "./harness.ts";

function resultText(harness: Harness): string {
	const part = getToolResult(harness, "web_fetch").content[0];
	return part.type === "text" ? part.text : "";
}

describe("web_fetch tool", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllGlobals();
	});

	async function setup() {
		const harness = await createHarness({ extensionFactories: [createWebFetchExtension()] });
		harnesses.push(harness);
		return harness;
	}

	const call = (args: Record<string, string>) => fauxAssistantMessage([fauxToolCall("web_fetch", args)]);

	it("is active by default", async () => {
		const harness = await setup();
		expect(harness.session.getActiveToolNames()).toContain("web_fetch");
	});

	it("converts HTML, asks a model with the prompt, and caches the page", async () => {
		const harness = await setup();
		const fetchMock = vi.fn(
			async () =>
				new Response("<html><body><h1>Release</h1><p>Version 2 ships today.</p></body></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const sideRequests: string[] = [];
		const answer = (context: TranscriptContext) => {
			sideRequests.push(JSON.stringify(context.messages));
			expect(getCurrentSystemPrompt(context.messages)).toContain("Extract and summarize the requested information");
			return fauxAssistantMessage("Version 2 ships today.");
		};
		harness.setResponses([
			call({ url: "http://example.com/news", prompt: "What ships?" }),
			answer,
			call({ url: "http://example.com/news", prompt: "What ships?" }),
			answer,
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fetch");

		// Upgraded to https; the second call is served from the cache.
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]).toEqual([
			expect.stringMatching(/^https:\/\/example\.com\/news/),
			expect.anything(),
		]);
		expect(sideRequests[0]).toContain("Release\\n=======");
		expect(sideRequests[0]).toContain('The user requested the following: \\"What ships?\\"');
		const text = resultText(harness);
		expect(text).toContain("URL: http://example.com/news (final: https://example.com/news)");
		expect(text).toContain("Status: 200 OK | Content-Type: text/html; charset=utf-8 | Size: 71 bytes");
		expect(text).toContain("Version 2 ships today.");
	});

	it("reports a redirect to another host without following it", async () => {
		const harness = await setup();
		vi.stubGlobal(
			"fetch",
			async () => new Response(null, { status: 301, headers: { location: "https://other.org/x" } }),
		);
		harness.setResponses([call({ url: "https://example.com/a", prompt: "p" }), fauxAssistantMessage("done")]);
		await harness.session.prompt("fetch");
		const text = resultText(harness);
		expect(text).toContain("REDIRECT DETECTED");
		expect(text).toContain('- url: "https://other.org/x"');
	});

	it("returns the raw content when the processing model fails", async () => {
		const harness = await setup();
		vi.stubGlobal(
			"fetch",
			async () => new Response("plain body", { status: 200, headers: { "content-type": "text/plain" } }),
		);
		harness.setResponses([
			call({ url: "https://example.com/a.txt", prompt: "p" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "model down" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fetch");
		const text = resultText(harness);
		expect(text).toContain("[Content processing failed (model down). The raw fetched content follows.]");
		expect(text).toContain("plain body");
	});

	it("saves binary content to a file", async () => {
		const harness = await setup();
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(new Uint8Array([137, 80, 78, 71, 0, 1]), {
					status: 200,
					headers: { "content-type": "image/png" },
				}),
		);
		harness.setResponses([call({ url: "https://example.com/a.png", prompt: "p" }), fauxAssistantMessage("done")]);
		await harness.session.prompt("fetch");
		const text = resultText(harness);
		expect(text).toContain("[No text could be extracted from this binary content.]");
		const path = /saved to (.+\.png)\./.exec(text)?.[1];
		expect(path).toBeDefined();
		expect([...readFileSync(path as string)]).toEqual([137, 80, 78, 71, 0, 1]);
	});

	it("saves a PDF and says how to get its text when pdftotext is missing", async () => {
		const harness = await setup();
		// An empty PATH: no pdftotext, whatever this machine has installed.
		const emptyDir = mkdtempSync(join(tmpdir(), "diffra-no-pdftotext-"));
		vi.stubEnv("PATH", emptyDir);
		try {
			vi.stubGlobal(
				"fetch",
				async () =>
					new Response("%PDF-1.4\n...", { status: 200, headers: { "content-type": "application/octet-stream" } }),
			);
			harness.setResponses([call({ url: "https://example.com/doc", prompt: "p" }), fauxAssistantMessage("done")]);
			await harness.session.prompt("fetch");
		} finally {
			vi.unstubAllEnvs();
			rmSync(emptyDir, { recursive: true, force: true });
		}
		const text = resultText(harness);
		expect(text).toContain(
			"[No text could be extracted from this binary content. pdftotext is not installed. Install poppler-utils to enable PDF text extraction",
		);
		expect(text).toMatch(/saved to .+\.pdf\./);
	});

	it("reports HTTP errors and invalid URLs as tool errors", async () => {
		const harness = await setup();
		vi.stubGlobal("fetch", async () => new Response("nope", { status: 404, statusText: "Not Found" }));
		harness.setResponses([
			call({ url: "https://example.com/missing", prompt: "p" }),
			call({ url: "ftp://example.com/x", prompt: "p" }),
			call({ url: "https://user:pw@example.com/x", prompt: "p" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fetch");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		const texts = results.map((message) => (message.content[0].type === "text" ? message.content[0].text : ""));
		expect(results.every((message) => message.isError)).toBe(true);
		expect(texts[0]).toContain(
			"Error during fetch for https://example.com/missing: Request failed with status code 404 Not Found",
		);
		expect(texts[1]).toContain("The 'url' must be a valid URL starting with http:// or https://.");
		expect(texts[2]).toContain("The 'url' must not include credentials.");
	});
});
