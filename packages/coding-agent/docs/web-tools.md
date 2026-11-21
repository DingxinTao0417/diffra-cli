# Fetch and Search the Web

Diffra has two built-in web tools: `web_fetch` reads one URL, and `web_search` searches the web through a DashScope search agent. They come from the built-in extensions `builtin:web-fetch` and `builtin:web-search`; `-builtin:web-fetch` or `-builtin:web-search` in the [`extensions` setting](settings.md#resources) turns one off. Calls are not confirmed, like other tools (see [Run Diffra Safely](security.md)).

## web_fetch

`web_fetch` is active by default. It takes:

| Parameter | Required | Meaning |
|---|---|---|
| `url` | yes | An `http://` or `https://` URL without credentials |
| `prompt` | yes | What to extract from the page |
| `format` | no | Only the `Accept` header: `auto` (default) prefers Markdown, then HTML, then plain text; `markdown`, `html`, and `text` prefer that type |

Diffra fetches the URL, converts HTML to Markdown with [turndown](https://github.com/mixmark-io/turndown) (leaving out scripts, styles, and images), and asks a model to answer `prompt` from the page. The answer comes back after a header with the URL, status, content type, and size:

- `http://` URLs to public hosts without an explicit port are fetched over HTTPS. When the HTTPS connection fails, the URL is fetched as given. Localhost, single-label hosts, `.local`/`.internal`/`.lan` names, and private IP addresses are fetched as given.
- GitHub `blob` URLs are fetched from `raw.githubusercontent.com`.
- Redirects within the same host (with or without `www.`), scheme, and port are followed, up to 10. A redirect to another host is not followed; the result names the target so the model can fetch it in a new call.
- Responses are limited to 10 MB and 60 seconds. Text longer than 100,000 characters is cut, and the full text is saved to a temporary file whose path the result names.
- Binary content, such as images, PDFs, and archives, is saved to a temporary file. Use `read` on saved images. When the `pdftotext` program is installed (from poppler-utils, or the xpdf build that ships with Git for Windows), the text of a PDF is extracted, up to 100,000 characters, and used like a page's text; otherwise the result says how to install it.
- Markdown pages from well-known documentation sites (for example `developer.mozilla.org` and `docs.python.org`) are returned as fetched, without the model step.
- The same URL with the same `format` is served from a cache for 15 minutes within a session.

The model step uses the [`fastModel` setting](settings.md) when it names a model, otherwise the session model. When that request fails, the result carries the raw page text instead. `DIFFRA_WEB_FETCH_PROCESSING_TIMEOUT_MS` changes its 300-second limit.

HTTP errors, unreachable hosts, and invalid URLs are tool errors, for example `Error during fetch for https://example.com/missing: Request failed with status code 404 Not Found`.

## web_search

`web_search` takes a `query` of at least 2 characters. One call sends the query to a DashScope model with DashScope's server-side `web_search` tool and, unless turned off, `web_extractor`, which opens result pages. The result lists the narrated findings, the pages the search agent opened, other result URLs, and the queries it ran, followed by a citation policy that asks the model to end its answer with a `Sources:` list.

### When it is available

The tool is declared to the model only while a search backend is available:

1. **Automatic.** With nothing configured, it turns on when the session model is an OpenAI-compatible model on a DashScope-compatible endpoint with an API key, for example the Qwen Token Plan providers or a [`models.json`](models.md#configure-a-compatible-endpoint) provider on `dashscope.aliyuncs.com`. Searches then run on `qwen3.8-flash` through that endpoint and key. Coding Plan endpoints (`coding.*`) are not used.
2. **A configured search model.** `webSearch.model` names a model as `provider/model-id`. Its provider must use a DashScope-compatible `https` endpoint and have an API key.
3. **Environment only.** `WEB_SEARCH_BASE_URL` sets the endpoint, `WEB_SEARCH_MODEL` the plain model id, and `WEB_SEARCH_API_KEY` (or `DASHSCOPE_API_KEY`) the key.

DashScope-compatible endpoints are `dashscope.aliyuncs.com`, `dashscope-intl.aliyuncs.com`, `dashscope-us.aliyuncs.com`, `*.maas.aliyuncs.com`, `*.maas.qwencloudapi.com`, `*.maas.qianwenaiapi.com`, and Alibaba internal hosts. `webSearch.allowedHosts` adds hosts for the configured paths 2 and 3, never for the automatic one.

Diffra chooses the backend when a session starts and when the model changes. When nothing configures search and the model cannot back it, the tool stays off without a message. When search is turned on with `webSearch.enabled: true`, a model, or the environment, but cannot work, Diffra shows a warning that says what is missing, for example:

```text
WebSearch is enabled but no search model is configured.
Set a search model on a DashScope-compatible provider in settings.json (recommended: qwen3.8-flash):
  { "webSearch": { "enabled": true, "model": "<provider>/qwen3.8-flash" } }
```

A search that runs out of time returns what arrived when at least one search ran, marked as partial; otherwise it is a tool error. A backend that answers without searching is retried once. Searches beyond `maxPerSession` in one session are skipped, and the model is told to continue with what it has. The count restarts when you start, resume, or fork a session.

### Settings

```json
{
  "webSearch": {
    "model": "dash/qwen3.8-flash",
    "webExtractor": true,
    "timeoutMs": 120000,
    "maxPerSession": 200
  }
}
```

| Setting | Environment override | Default | Meaning |
|---|---|---|---|
| `webSearch.enabled` | `ENABLE_WEB_SEARCH` | unset | `false` turns the tool off. `true` without a model only warns when no backend can be derived |
| `webSearch.model` | `WEB_SEARCH_MODEL` | unset | Search model as `provider/model-id`; with `WEB_SEARCH_BASE_URL`, the plain model id |
| `webSearch.webExtractor` | `WEB_SEARCH_EXTRACTOR` | `true` | Let the search agent open result pages (billed separately by DashScope) |
| `webSearch.timeoutMs` | `WEB_SEARCH_TIMEOUT_MS` | `120000` | Time budget of one search, at most `600000` |
| `webSearch.maxPerSession` | `WEB_SEARCH_MAX_PER_SESSION` | `200` | `web_search` calls per session, at most `10000` |
| `webSearch.allowedHosts` | `WEB_SEARCH_ALLOWED_HOSTS` | `[]` | Extra trusted endpoint host suffixes for configured backends; comma-separated in the variable |
| | `WEB_SEARCH_BASE_URL` | unset | Endpoint for an environment-only backend |
| | `WEB_SEARCH_API_KEY` | unset | Key for `WEB_SEARCH_BASE_URL`; `DASHSCOPE_API_KEY` is used when it is unset |

Empty environment variables count as unset. Other search services, such as Tavily, can be added as [MCP servers](mcp.md).

## Differences from Qwen Code

- `pdftotext` counts as installed when it starts at all; Qwen Code also requires `pdftotext -v` to exit with 0, which the xpdf build does not.
- `web_search` uses only the DashScope search agent; the Qwen subscription search backend is not included.
- Neither tool asks for permission in the default `yolo` [approval mode](approval-modes.md).
