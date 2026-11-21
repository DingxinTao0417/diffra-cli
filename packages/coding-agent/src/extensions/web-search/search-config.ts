/**
 * Which search backend `web_search` uses, from the `webSearch` setting, its environment overrides, and
 * the session model. Only DashScope-compatible endpoints serve the search tools of the Responses API,
 * so a backend is a DashScope model on such an endpoint plus an API key for it.
 */

import type { Api, Model, ProviderHeaders } from "@diffra-ai/ai";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { WebSearchSettings } from "../../core/settings-schema.ts";

/** A DashScope search backend: the model the search request runs on and where to send it. */
export interface WebSearchBackend {
	modelId: string;
	baseUrl: string;
	apiKey: string;
	/** Provider headers; a `null` value removes a default header. */
	headers?: ProviderHeaders;
	webExtractor: boolean;
	timeoutMs: number;
}

/**
 * The outcome of choosing a backend. `silent` problems keep `web_search` off without telling the
 * user, as when nothing configures search and the session model cannot back it.
 */
export type WebSearchGate =
	| { kind: "ready"; backend: WebSearchBackend }
	| { kind: "unavailable"; notice: string; silent: boolean };

/** `webSearch` settings with the environment overrides applied. */
export interface ResolvedWebSearchSettings extends WebSearchSettings {
	/** `WEB_SEARCH_BASE_URL`: an endpoint configured only through the environment. */
	baseUrl?: string;
	/** Environment variable holding the key for `baseUrl`. */
	apiKeyEnv?: string;
}

export const DEFAULT_WEB_SEARCH_MODEL = "qwen3.8-flash";
const DEFAULT_DASHSCOPE_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const MAX_TIMEOUT_MS = 600_000;
const MAX_PER_SESSION = 10_000;
const DASHSCOPE_HOST_SUFFIXES = [
	"dashscope.aliyuncs.com",
	"dashscope-intl.aliyuncs.com",
	"dashscope-us.aliyuncs.com",
	"maas.qianwenaiapi.com",
	"maas.qwencloudapi.com",
	"maas.aliyuncs.com",
	"alibaba-inc.com",
	"aliyun-inc.com",
];

/**
 * Apply the environment overrides to the `webSearch` setting. An empty variable counts as unset, so
 * an exported empty value does not override the setting.
 */
export function resolveWebSearchSettings(
	settings: WebSearchSettings | undefined,
	env: NodeJS.ProcessEnv,
): ResolvedWebSearchSettings {
	const read = (name: string) => env[name]?.trim() || undefined;
	const positive = (name: string) => {
		const value = Number(read(name));
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	};
	const enabled = read("ENABLE_WEB_SEARCH");
	const extractor = read("WEB_SEARCH_EXTRACTOR");
	const hosts = (read("WEB_SEARCH_ALLOWED_HOSTS") ?? "")
		.split(",")
		.map((host) => host.trim())
		.filter(Boolean);
	const baseUrl = read("WEB_SEARCH_BASE_URL");
	return {
		enabled: enabled !== undefined ? isTruthy(enabled) : settings?.enabled,
		model: read("WEB_SEARCH_MODEL") ?? settings?.model,
		webExtractor: extractor !== undefined ? isTruthy(extractor) : settings?.webExtractor,
		timeoutMs: positive("WEB_SEARCH_TIMEOUT_MS") ?? settings?.timeoutMs,
		maxPerSession: positive("WEB_SEARCH_MAX_PER_SESSION") ?? settings?.maxPerSession,
		allowedHosts: hosts.length > 0 ? hosts : settings?.allowedHosts,
		baseUrl,
		apiKeyEnv: baseUrl ? (read("WEB_SEARCH_API_KEY") ? "WEB_SEARCH_API_KEY" : "DASHSCOPE_API_KEY") : undefined,
	};
}

function isTruthy(value: string): boolean {
	return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

/** The time budget of one search: the setting when it is a whole number of milliseconds up to 600000. */
export function resolveTimeoutMs(value: number | undefined): number {
	return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMEOUT_MS
		? value
		: SETTINGS_DEFAULTS.webSearch.timeoutMs;
}

/** The per-session call cap: the setting when it is a whole number up to 10000. */
export function resolveMaxPerSession(value: number | undefined): number {
	return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= MAX_PER_SESSION
		? value
		: SETTINGS_DEFAULTS.webSearch.maxPerSession;
}

/** Choose the search backend, or explain why there is none. */
export async function evaluateWebSearchGate(
	settings: ResolvedWebSearchSettings,
	env: NodeJS.ProcessEnv,
	session: { model: Model<Api> | undefined; modelRegistry: ModelRegistry },
): Promise<WebSearchGate> {
	if (settings.enabled === false) {
		return { kind: "unavailable", notice: "WebSearch is disabled by configuration.", silent: true };
	}
	const extraHosts = normalizeAllowedHosts(settings.allowedHosts);
	const common = {
		webExtractor: settings.webExtractor ?? SETTINGS_DEFAULTS.webSearch.webExtractor,
		timeoutMs: resolveTimeoutMs(settings.timeoutMs),
	};
	const selector = settings.model?.trim();
	if (!selector) {
		if (!settings.baseUrl) {
			const derived = await deriveFromSessionModel(session, common);
			if (derived.kind === "ready" || settings.enabled !== true) return derived;
		}
		return {
			kind: "unavailable",
			silent: false,
			notice: `WebSearch is enabled but no search model is configured.\nSet a search model on a DashScope-compatible provider in settings.json (recommended: ${DEFAULT_WEB_SEARCH_MODEL}):\n  { "webSearch": { "enabled": true, "model": "<provider>/${DEFAULT_WEB_SEARCH_MODEL}" } }\nOr through the environment: ENABLE_WEB_SEARCH=true WEB_SEARCH_MODEL=${DEFAULT_WEB_SEARCH_MODEL} WEB_SEARCH_BASE_URL=${DEFAULT_DASHSCOPE_BASE_URL} (plus WEB_SEARCH_API_KEY).`,
		};
	}

	if (settings.baseUrl) {
		const issue = classifyBaseUrl(settings.baseUrl, extraHosts);
		if (issue === "insecure") {
			return unavailable(
				`WebSearch is enabled but WEB_SEARCH_BASE_URL (${settings.baseUrl}) uses plaintext HTTP. The search request carries a bearer API key; use an https:// endpoint.`,
			);
		}
		if (issue) {
			return unavailable(
				`WebSearch is enabled but WEB_SEARCH_BASE_URL (${settings.baseUrl}) is not a DashScope-compatible endpoint. If it serves the DashScope Responses API, add its host to webSearch.allowedHosts (or WEB_SEARCH_ALLOWED_HOSTS).`,
			);
		}
		const keyEnv = settings.apiKeyEnv ?? "DASHSCOPE_API_KEY";
		const apiKey = env[keyEnv]?.trim();
		if (!apiKey) {
			return unavailable(
				`WebSearch is enabled with WEB_SEARCH_BASE_URL but the API key variable ${keyEnv} is not set. Set WEB_SEARCH_API_KEY (or DASHSCOPE_API_KEY).`,
			);
		}
		return { kind: "ready", backend: { modelId: selector, baseUrl: settings.baseUrl, apiKey, ...common } };
	}

	const model = findExactModelReferenceMatch(selector, session.modelRegistry.getAll());
	if (!model) {
		return unavailable(
			`WebSearch is enabled but the search model "${selector}" does not match any model in the model registry. Use provider/model-id, for example "<provider>/${DEFAULT_WEB_SEARCH_MODEL}".`,
		);
	}
	const auth = await session.modelRegistry.getApiKeyAndHeaders(model);
	const baseUrl = (auth.ok ? auth.baseUrl : undefined) ?? model.baseUrl;
	const issue = classifyBaseUrl(baseUrl, extraHosts);
	if (issue === "insecure") {
		return unavailable(
			`WebSearch search model "${selector}" resolves to a plaintext-HTTP endpoint (${baseUrl}). The search request carries a bearer API key; use an https:// baseUrl.`,
		);
	}
	if (issue) {
		return unavailable(
			`WebSearch search model "${selector}" resolves to a non-DashScope endpoint (${baseUrl}). The web_search backend requires a DashScope-compatible baseUrl; if that host serves the DashScope Responses API, add it to webSearch.allowedHosts (or WEB_SEARCH_ALLOWED_HOSTS).`,
		);
	}
	if (!auth.ok || !auth.apiKey) {
		return unavailable(
			`WebSearch search model "${selector}" has no API key: ${auth.ok ? `no key is configured for provider "${model.provider}"` : auth.error}. Log in with /login or set the provider's API key.`,
		);
	}
	return {
		kind: "ready",
		backend: { modelId: model.id, baseUrl, apiKey: auth.apiKey, headers: auth.headers, ...common },
	};
}

function unavailable(notice: string): WebSearchGate {
	return { kind: "unavailable", notice, silent: false };
}

/**
 * With nothing configured, search runs on DashScope's search model through the session model's own
 * endpoint and key, when that endpoint serves the search tools. Coding Plan endpoints are left out:
 * the search tools are not verified there.
 */
async function deriveFromSessionModel(
	session: { model: Model<Api> | undefined; modelRegistry: ModelRegistry },
	common: { webExtractor: boolean; timeoutMs: number },
): Promise<WebSearchGate> {
	const silent = (reason: string): WebSearchGate => ({
		kind: "unavailable",
		silent: true,
		notice: `WebSearch is not configured and no backend could be derived automatically: ${reason}.`,
	});
	const model = session.model;
	if (!model) return silent("no model is selected");
	if (model.api !== "openai-completions" && model.api !== "openai-responses") {
		return silent(
			`the selected model uses the ${model.api} API, but the search request requires an OpenAI-compatible provider`,
		);
	}
	const auth = await session.modelRegistry.getApiKeyAndHeaders(model);
	const baseUrl = (auth.ok ? auth.baseUrl : undefined) ?? model.baseUrl;
	if (classifyBaseUrl(baseUrl, []) !== undefined || /^coding(-intl)?\./i.test(hostOf(baseUrl))) {
		return silent(`endpoint host ${hostOf(baseUrl)} is not known to serve the DashScope search tools`);
	}
	if (!auth.ok || !auth.apiKey) return silent("the selected model has no usable API key");
	return {
		kind: "ready",
		backend: { modelId: DEFAULT_WEB_SEARCH_MODEL, baseUrl, apiKey: auth.apiKey, headers: auth.headers, ...common },
	};
}

/** Why `baseUrl` cannot carry a search request, or undefined when it can. */
function classifyBaseUrl(
	baseUrl: string,
	extraHosts: readonly string[],
): "invalid" | "insecure" | "unknown-host" | undefined {
	if (!URL.canParse(baseUrl)) return "invalid";
	const url = new URL(baseUrl);
	if (url.protocol !== "https:") return "insecure";
	const hostname = url.hostname.toLowerCase();
	const known = [...DASHSCOPE_HOST_SUFFIXES, ...extraHosts].some(
		(suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
	);
	return known ? undefined : "unknown-host";
}

/** Trimmed, lower-cased hosts; entries without a dot are ignored. */
function normalizeAllowedHosts(hosts: readonly string[] | undefined): string[] {
	return [...new Set((hosts ?? []).map((host) => host.trim().toLowerCase()).filter((host) => host.includes(".")))];
}

function hostOf(url: string): string {
	return URL.canParse(url) ? new URL(url).hostname : "[invalid]";
}
