/**
 * The `web_fetch` tool: fetch one URL, turn the page into text, and have a model answer the call's
 * prompt from it. Same-site redirects are followed; a redirect to another site is reported instead.
 */

import type { Api, Model } from "@diffra-ai/ai";
import { uuidv7 } from "@diffra-ai/ai";
import { Text } from "@diffra-ai/tui";
import { Type } from "typebox";
import { VERSION } from "../../config.ts";
import { StringEnum } from "../../core/extensions/diffra-ai-extension-view.ts";
import type { ExtensionToolContext, ToolDefinition } from "../../core/extensions/types.ts";
import { resolveFastModel } from "../../core/fast-model.ts";
import type { Settings } from "../../core/settings-schema.ts";
import { formatSize } from "../../core/tools/truncate.ts";
import { getDiffraUserAgent } from "../../utils/diffra-user-agent.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import { htmlToMarkdown } from "./html-to-markdown.ts";
import { fetchPage, isConnectionError, isPrivateHost, type PageFetchResult } from "./page-fetch.ts";
import { extractPdfText } from "./pdf-text.ts";
import { isPreapprovedUrl } from "./preapproved-hosts.ts";

export const WEB_FETCH_TOOL_NAME = "web_fetch";

const webFetchSchema = Type.Object({
	url: Type.String({ description: "The URL to fetch content from" }),
	prompt: Type.String({ description: "The prompt to run on the fetched content" }),
	format: Type.Optional(
		StringEnum(["auto", "markdown", "html", "text"] as const, {
			description:
				"Preferred content format (Accept header only): auto (default, prefers markdown), markdown, html, or text. All content is normalized to plain text.",
		}),
	),
});

type WebFetchFormat = "auto" | "markdown" | "html" | "text";

/** `details` of a `web_fetch` result: the one-line summary the result row shows. */
export type WebFetchDetails = { summary: string };

const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_PROCESSING_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 10;
const MAX_CONTENT_CHARS = 100_000;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_CAPACITY = 32;
const MAX_CACHEABLE_CHARS = 2 * 1024 * 1024;

const ACCEPT_HEADERS: Record<WebFetchFormat, string> = {
	auto: "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1",
	markdown: "text/markdown, */*;q=0.1",
	html: "text/html, */*;q=0.1",
	text: "text/plain, */*;q=0.1",
};

const DESCRIPTION = `Fetches content from a specified URL and processes it using an AI model
- Takes a URL and a prompt as input
- Supports content negotiation for markdown (reduces tokens by ~80%)
- Fetches the URL content and converts HTML to Markdown (links preserved)
- Processes the content with the prompt using an AI model
- Returns the model's response about the content, prefixed with fetch metadata (HTTP status, content type, size)
- Use this tool when you need to retrieve and analyze web content

Usage notes:
  - IMPORTANT: This tool cannot access authenticated or private URLs (e.g. Google Docs, Confluence, Jira, private GitHub). If an MCP-provided web fetch tool is available, prefer it, as it may have fewer restrictions. MCP tools start with "mcp__".
  - The URL must be a fully-formed valid URL
  - Plain-http URLs to public hosts are upgraded to https automatically; localhost and private hosts are fetched as given
  - When a URL redirects to a different host, the redirect is NOT followed; the tool returns the redirect URL so you can call web_fetch again with it
  - Binary content (PDFs, images, archives) is saved to a local file and the result includes its path; use read on images. The text of a PDF is extracted when pdftotext is installed
  - Repeated fetches of the same URL within 15 minutes are served from a cache
  - The prompt should describe what information you want to extract from the page
  - format (optional) only sets the Accept header: "auto" (default) prefers markdown and accepts HTML, text, or anything else; "markdown", "html", and "text" prefer that type. All content is normalized to text.
  - This tool does not modify files (other than saving fetched binary content)`;

interface FetchedPage {
	kind: "page";
	fetchedAt: number;
	status: number;
	statusText: string;
	contentType: string;
	byteLength: number;
	finalUrl: string;
	content: string;
	/** The content was cut to the size limit; the full text is in `fullTextPath`. */
	fullTextPath?: string;
	/** Binary content saved to a file; `note` says why no text came out of it. */
	binary?: { path: string; mimeType: string; note?: string };
}

type PageRedirect = Extract<PageFetchResult, { kind: "redirect" }>;

/** Create `web_fetch`. Fetched pages are cached per session for 15 minutes. */
export function createWebFetchToolDefinition(options: {
	getSettings(): Settings;
}): ToolDefinition<typeof webFetchSchema, WebFetchDetails> {
	const cache = new Map<string, FetchedPage>();
	return {
		name: WEB_FETCH_TOOL_NAME,
		label: "WebFetch",
		description: DESCRIPTION,
		promptSnippet: "Fetch a URL and extract information from it with a prompt",
		parameters: webFetchSchema,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const abortSignal = signal ?? new AbortController().signal;
			const url = rewriteGitHubBlobUrl(params.url);
			const problem = validateParams(url, params.prompt);
			if (problem) throw new Error(problem);
			const startedAt = Date.now();
			const elapsed = () => ` in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
			const accept = ACCEPT_HEADERS[params.format ?? "auto"];
			let page: FetchedPage | PageRedirect;
			try {
				page = await getPage(
					cache,
					`${ctx.sessionManager.getSessionId()}|${accept} ${url}`,
					url,
					accept,
					abortSignal,
				);
			} catch (error) {
				if (abortSignal.aborted) throw error;
				throw new Error(
					`Error during fetch for ${params.url}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (page.kind === "redirect") {
				const text = `REDIRECT DETECTED: The URL redirects to a different host (or scheme/port), which was not followed automatically.\n\nOriginal URL: ${page.originalUrl}\nRedirect URL: ${page.redirectUrl}\nStatus: ${page.status}\n\nTo fetch the redirected content, call ${WEB_FETCH_TOOL_NAME} again with:\n- url: "${page.redirectUrl}"\n- prompt: "${params.prompt}"`;
				return {
					content: [{ type: "text", text }],
					details: {
						summary: `Redirected to ${hostOf(page.redirectUrl)} (${page.status}), not followed${elapsed()}`,
					},
				};
			}
			return processPage(page, params.url, params.prompt, ctx, options.getSettings(), abortSignal, elapsed);
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const prompt = args.prompt ? theme.fg("muted", ` ${truncate(args.prompt, 80)}`) : "";
			text.setText(
				`${theme.fg("toolTitle", theme.bold(WEB_FETCH_TOOL_NAME))} ${theme.fg("accent", args.url ?? "")}${prompt}`,
			);
			return text;
		},
		renderResult(result, { expanded }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const output = result.content.find((part) => part.type === "text")?.text ?? "";
			if (context.isError) {
				text.setText(`\n${theme.fg("error", output)}`);
			} else {
				const summary = theme.fg("muted", result.details?.summary ?? "");
				text.setText(expanded ? `\n${summary}\n${theme.fg("toolOutput", output)}` : `\n${summary}`);
			}
			return text;
		},
	};
}

/** Ask a model for what the prompt wants from the page; the raw text comes back when that fails. */
async function processPage(
	page: FetchedPage,
	requestedUrl: string,
	prompt: string,
	ctx: ExtensionToolContext,
	settings: Settings,
	signal: AbortSignal,
	elapsed: () => string,
) {
	const urlLine =
		page.finalUrl !== requestedUrl ? `URL: ${requestedUrl} (final: ${page.finalUrl})` : `URL: ${requestedUrl}`;
	const header = `${urlLine}\nStatus: ${page.status} ${page.statusText || "OK"} | Content-Type: ${page.contentType || "unknown"} | Size: ${page.byteLength.toLocaleString("en-US")} bytes${page.fullTextPath ? `\nFull extracted text saved to: ${page.fullTextPath}. Page through it with read using path, offset and limit.` : ""}`;
	const binaryNote = page.binary
		? `\n\n[Binary content (${page.binary.mimeType || "unknown"}, ${formatSize(page.byteLength)}) saved to ${page.binary.path}.${page.binary.mimeType.startsWith("image/") ? " Use read to view it." : ""}]`
		: "";
	const summary = `Received ${formatSize(page.byteLength)} (${page.status} ${page.statusText || "OK"}) from ${hostOf(requestedUrl)}${page.binary ? `, binary saved to ${page.binary.path}` : ""}${elapsed()}`;
	const result = (text: string, suffix = "") => ({
		content: [{ type: "text" as const, text }],
		details: { summary: `${summary}${suffix}` },
	});

	if (page.binary && !page.content) {
		const why = page.binary.note ? ` ${page.binary.note}` : "";
		return result(`${header}\n\n[No text could be extracted from this binary content.${why}]${binaryNote}`);
	}
	if (isPreapprovedUrl(page.finalUrl) && page.contentType.includes("text/markdown") && !page.fullTextPath) {
		return result(`${header}\n\n${page.content}${binaryNote}`);
	}

	const model = resolveFastModel(settings, ctx.modelRegistry, ctx.model);
	const request = `The user requested the following: "${prompt}".\n\nI have fetched the content from ${requestedUrl}. Fetch metadata:\n${header}\n\nPlease use the following content to answer the user's request.\n\n---\n${page.content}\n---`;
	try {
		if (!model) throw new Error("no model is selected");
		const answer = await askModel(
			model,
			request,
			ctx,
			AbortSignal.any([signal, AbortSignal.timeout(processingTimeoutMs())]),
		);
		return result(
			`${header}\n\n${answer || "[The processing model returned no content. The fetch itself succeeded; see the metadata above.]"}${binaryNote}`,
		);
	} catch (error) {
		if (signal.aborted) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		return result(
			`${header}\n\n[Content processing failed (${reason}). The raw fetched content follows.]\n\n${page.content}${binaryNote}`,
			", processing failed, raw content returned",
		);
	}
}

async function askModel(
	model: Model<Api>,
	request: string,
	ctx: ExtensionToolContext,
	signal: AbortSignal,
): Promise<string> {
	const response = await ctx.modelRegistry.complete(
		model,
		{
			systemPrompt:
				"Extract and summarize the requested information from the provided web content. Be concise and accurate. Respond only with the requested information.",
			messages: [{ role: "user", content: [{ type: "text", text: request }], timestamp: Date.now() }],
		},
		{ signal, cacheRetention: "none", sessionId: uuidv7() },
	);
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(response.errorMessage ?? `the model request ended with ${response.stopReason}`);
	}
	return response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("")
		.trim();
}

/** The page from the cache when fetched within 15 minutes, otherwise fetched and cached. */
async function getPage(
	cache: Map<string, FetchedPage>,
	key: string,
	url: string,
	accept: string,
	signal: AbortSignal,
): Promise<FetchedPage | PageRedirect> {
	const cached = cache.get(key);
	if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
		// Re-insert so the map's order stays least recently used first.
		cache.delete(key);
		cache.set(key, cached);
		return cached;
	}
	const fetchOptions = {
		headers: { Accept: accept, "User-Agent": getDiffraUserAgent(VERSION) },
		signal,
		timeoutMs: FETCH_TIMEOUT_MS,
		maxBytes: MAX_RESPONSE_BYTES,
		maxRedirects: MAX_REDIRECTS,
	};
	const upgraded = upgradeToHttps(url);
	let response: PageFetchResult;
	let usedPlainHttp = false;
	try {
		response = await fetchPage(upgraded, fetchOptions);
	} catch (error) {
		// A public host without HTTPS: fall back to the URL as given.
		if (upgraded === url || !isConnectionError(error)) throw error;
		response = await fetchPage(url, fetchOptions);
		usedPlainHttp = true;
	}
	if (response.kind === "redirect") return response;
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`Request failed with status code ${response.status} ${response.statusText}`);
	}
	const page = await toPage(response, signal);
	if (!usedPlainHttp && page.content.length <= MAX_CACHEABLE_CHARS) {
		cache.delete(key);
		cache.set(key, page);
		while (cache.size > CACHE_CAPACITY) cache.delete(cache.keys().next().value as string);
	}
	return page;
}

async function toPage(
	response: Extract<PageFetchResult, { kind: "response" }>,
	signal: AbortSignal,
): Promise<FetchedPage> {
	const mimeType = (response.contentType.split(";")[0] ?? "").trim().toLowerCase();
	const base = {
		kind: "page" as const,
		fetchedAt: Date.now(),
		status: response.status,
		statusText: response.statusText,
		contentType: response.contentType,
		byteLength: response.body.length,
		finalUrl: response.finalUrl,
	};
	const pdf = mimeType === "application/pdf" || response.body.subarray(0, 5).toString("latin1") === "%PDF-";
	if (pdf || isBinary(mimeType, response.body)) {
		const path = await writeOutputFile("diffra-web-fetch", pdf ? ".pdf" : extensionFor(mimeType), response.body);
		if (!pdf) return { ...base, content: "", binary: { path, mimeType } };
		const text = await extractPdfText(path, signal);
		if (text.kind === "none") return { ...base, content: "", binary: { path, mimeType, note: text.reason } };
		return { ...base, content: text.text, binary: { path, mimeType } };
	}
	const decoded = response.body.toString("utf-8");
	const content = mimeType === "text/html" || mimeType === "application/xhtml+xml" ? markdownOf(decoded) : decoded;
	if (content.length <= MAX_CONTENT_CHARS) return { ...base, content };
	const fullTextPath = await writeOutputFile("diffra-web-fetch", ".txt", content);
	return {
		...base,
		content: `${content.slice(0, MAX_CONTENT_CHARS - 2000)}\n\n[Content truncated to ${MAX_CONTENT_CHARS - 2000} of ${content.length} characters.]`,
		fullTextPath,
	};
}

/** Markdown of a page; HTML turndown cannot parse is kept as it came, as in Qwen Code. */
function markdownOf(html: string): string {
	try {
		return htmlToMarkdown(html);
	} catch {
		return html;
	}
}

const TEXT_MIME_PATTERN =
	/^(text\/|application\/(json|xml|xhtml\+xml|javascript|ecmascript|x-yaml|yaml|toml|ld\+json|rss\+xml|atom\+xml)|image\/svg\+xml)/;

function isBinary(mimeType: string, body: Buffer): boolean {
	if (TEXT_MIME_PATTERN.test(mimeType) || mimeType.endsWith("+json") || mimeType.endsWith("+xml")) return false;
	if (mimeType && mimeType !== "application/octet-stream") return true;
	// Unknown or generic types: text when the start has no NUL bytes.
	return body.subarray(0, 8192).includes(0);
}

const EXTENSIONS: Record<string, string> = {
	"application/pdf": ".pdf",
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"application/zip": ".zip",
	"application/gzip": ".gz",
};

function extensionFor(mimeType: string): string {
	return EXTENSIONS[mimeType] ?? ".bin";
}

/** Rewrite `github.com/<owner>/<repo>/blob/...` to the raw file on raw.githubusercontent.com. */
export function rewriteGitHubBlobUrl(url: string): string {
	if (!URL.canParse(url)) return url;
	const parsed = new URL(url);
	const host = parsed.hostname.toLowerCase();
	if (host !== "github.com" && host !== "www.github.com") return url;
	const rawPath = parsed.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, "$1/");
	if (rawPath === parsed.pathname) return url;
	parsed.hostname = "raw.githubusercontent.com";
	parsed.pathname = rawPath;
	return parsed.toString();
}

/** `http://` URLs to public hosts without an explicit port use HTTPS. */
export function upgradeToHttps(url: string): string {
	if (!url.toLowerCase().startsWith("http://") || isPrivateHost(url)) return url;
	const parsed = new URL(url);
	if (parsed.port !== "") return url;
	parsed.protocol = "https:";
	return parsed.toString();
}

function validateParams(url: string, prompt: string): string | undefined {
	if (url.trim() === "") return "The 'url' parameter cannot be empty.";
	if (!/^https?:\/\//i.test(url)) return "The 'url' must be a valid URL starting with http:// or https://.";
	if (!URL.canParse(url)) return "The 'url' is malformed and could not be parsed.";
	const parsed = new URL(url);
	if (parsed.username || parsed.password) return "The 'url' must not include credentials.";
	if (prompt.trim() === "") return "The 'prompt' parameter cannot be empty.";
	return undefined;
}

function processingTimeoutMs(): number {
	const value = Number(process.env.DIFFRA_WEB_FETCH_PROCESSING_TIMEOUT_MS);
	return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : DEFAULT_PROCESSING_TIMEOUT_MS;
}

function hostOf(url: string): string {
	return URL.canParse(url) ? new URL(url).hostname : url;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
