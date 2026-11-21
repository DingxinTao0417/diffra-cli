import { fauxAssistantMessage, fauxToolCall } from "@diffra-ai/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createWebSearchExtension } from "../../src/extensions/web-search/index.ts";
import { resolveWebSearchSettings } from "../../src/extensions/web-search/search-config.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const DASHSCOPE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";

const dashModelsJson = {
	providers: {
		dash: {
			baseUrl: DASHSCOPE_URL,
			api: "openai-completions",
			apiKey: "sk-dash",
			models: [{ id: "qwen3.8-flash" }, { id: "qwen-max" }],
		},
		other: {
			baseUrl: "https://api.example.com/v1",
			api: "openai-completions",
			apiKey: "sk-other",
			models: [{ id: "m1" }],
		},
	},
};

/** A Responses stream of one search with two sources, one opened page, and a narrated answer. */
function searchStream(): Response {
	const search = {
		type: "web_search_call",
		status: "completed",
		action: { query: "diffra release", sources: [{ url: "https://a.example/1" }, { url: "https://b.example/2" }] },
	};
	const extractor = { type: "web_extractor_call", status: "completed", urls: ["https://a.example/1"], output: "page" };
	const message = { type: "message", content: [{ type: "output_text", text: "Diffra 0.2 was released." }] };
	const events = [
		{ type: "response.output_item.added", item: { type: "web_search_call" } },
		{ type: "response.output_item.done", item: search },
		{ type: "response.output_item.done", item: extractor },
		{ type: "response.output_text.delta", delta: "Diffra 0.2 was released." },
		{
			type: "response.completed",
			response: {
				status: "completed",
				output: [search, extractor, message],
				usage: { x_tools: { web_search: { count: 2 } } },
			},
		},
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

describe("resolveWebSearchSettings", () => {
	it("lets non-empty environment variables override the setting", () => {
		const resolved = resolveWebSearchSettings(
			{ enabled: false, model: "dash/qwen-max", timeoutMs: 1000, allowedHosts: ["a.example"] },
			{
				ENABLE_WEB_SEARCH: "true",
				WEB_SEARCH_MODEL: "",
				WEB_SEARCH_TIMEOUT_MS: "abc",
				WEB_SEARCH_ALLOWED_HOSTS: "gw.example.com, b.example",
				WEB_SEARCH_BASE_URL: "https://gw.example.com/v1",
				WEB_SEARCH_API_KEY: "k",
			},
		);
		expect(resolved).toMatchObject({
			enabled: true,
			model: "dash/qwen-max",
			timeoutMs: 1000,
			allowedHosts: ["gw.example.com", "b.example"],
			baseUrl: "https://gw.example.com/v1",
			apiKeyEnv: "WEB_SEARCH_API_KEY",
		});
	});
});

describe("web_search tool", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	async function setup(settings: Partial<Settings> = {}) {
		const harness = await createHarness({
			settings,
			modelsJson: dashModelsJson,
			extensionFactories: [createWebSearchExtension()],
		});
		harnesses.push(harness);
		const notices: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
		});
		return { harness, notices };
	}

	const search = (query: string) => fauxAssistantMessage([fauxToolCall("web_search", { query })]);

	it("stays off without a notice when nothing configures it and the model cannot back it", async () => {
		const { harness, notices } = await setup();
		expect(harness.session.getActiveToolNames()).not.toContain("web_search");
		expect(notices).toEqual([]);
	});

	it("tells the user when it was enabled without a search model", async () => {
		const { harness, notices } = await setup({ webSearch: { enabled: true } });
		expect(harness.session.getActiveToolNames()).not.toContain("web_search");
		expect(notices[0]).toContain("WebSearch is enabled but no search model is configured.");
	});

	it("explains a search model on a non-DashScope endpoint", async () => {
		const { notices } = await setup({ webSearch: { model: "other/m1" } });
		expect(notices[0]).toContain('WebSearch search model "other/m1" resolves to a non-DashScope endpoint');
	});

	it("explains an environment-only backend without a key", async () => {
		vi.stubEnv("WEB_SEARCH_BASE_URL", DASHSCOPE_URL);
		vi.stubEnv("WEB_SEARCH_MODEL", "qwen3.8-flash");
		vi.stubEnv("DASHSCOPE_API_KEY", "");
		vi.stubEnv("WEB_SEARCH_API_KEY", "");
		const { notices } = await setup();
		expect(notices[0]).toContain("the API key variable DASHSCOPE_API_KEY is not set");
	});

	it("searches through the configured model and formats sources with the citation policy", async () => {
		const { harness } = await setup({ webSearch: { model: "dash/qwen3.8-flash" } });
		expect(harness.session.getActiveToolNames()).toContain("web_search");
		const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => searchStream());
		vi.stubGlobal("fetch", fetchMock);
		harness.setResponses([search("diffra release"), fauxAssistantMessage("done")]);
		await harness.session.prompt("search");

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(`${DASHSCOPE_URL}/responses`);
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-dash");
		const body = JSON.parse(init.body as string);
		expect(body).toMatchObject({ model: "qwen3.8-flash", stream: true, store: false });
		expect(body.tools).toEqual([{ type: "web_search" }, { type: "web_extractor" }]);

		const result = getToolResult(harness, "web_search");
		const text = result.content[0].type === "text" ? result.content[0].text : "";
		expect(text).toContain('Web search results for query: "diffra release"');
		expect(text).toContain("Diffra 0.2 was released.");
		expect(text).toContain("Opened evidence pages (read in full by the search agent):\n- https://a.example/1");
		expect(text).toContain(
			"Additional search candidates (returned by search, not opened; weaker evidence):\n- https://b.example/2",
		);
		expect(text).toContain("Citation policy:");
		expect(result.details).toMatchObject({ summary: expect.stringMatching(/^Did 2 searches in/) });
	});

	it("derives a backend from a session model on a DashScope endpoint", async () => {
		const { harness } = await setup();
		const model = harness.session.modelRuntime.getModel("dash", "qwen-max");
		await harness.session.setModel(model as NonNullable<typeof model>);
		expect(harness.session.getActiveToolNames()).toContain("web_search");
	});

	it("skips searches over the per-session budget", async () => {
		const { harness } = await setup({ webSearch: { model: "dash/qwen3.8-flash", maxPerSession: 1 } });
		vi.stubGlobal("fetch", async () => searchStream());
		harness.setResponses([search("first query"), search("second query"), fauxAssistantMessage("done")]);
		await harness.session.prompt("search");
		const text = getToolResult(harness, "web_search").content[0];
		expect(text.type === "text" && text.text).toContain(
			"this session has used its web search budget (1 of 1 web_search calls)",
		);
	});

	it("reports a backend that did not search", async () => {
		const { harness } = await setup({ webSearch: { model: "dash/qwen3.8-flash" } });
		const fetchMock = vi.fn(
			async () =>
				new Response(
					`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`,
					{
						status: 200,
					},
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		harness.setResponses([search("anything"), fauxAssistantMessage("done")]);
		await harness.session.prompt("search");
		const result = getToolResult(harness, "web_search");
		expect(result.isError).toBe(true);
		expect(result.content[0].type === "text" && result.content[0].text).toContain("did not perform a web search");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
