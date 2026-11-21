/**
 * The `web_search` tool as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createWebSearchExtension()` to their extension factories.
 *
 * The tool is declared to the model only while a search backend is available: one configured with
 * the `webSearch` setting or its environment variables, or derived from a session model on a
 * DashScope-compatible endpoint. The backend is chosen again when a session starts and when the model
 * changes. When search was turned on explicitly but cannot work, the user is told why.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { evaluateWebSearchGate, resolveWebSearchSettings } from "./search-config.ts";
import { createWebSearchToolDefinition, WEB_SEARCH_TOOL_NAME } from "./search-tool.ts";

/** Create the extension that registers `web_search` while a backend is available. */
export function createWebSearchExtension(): ExtensionFactory {
	return (diffra) => {
		let calls = 0;
		const settings = () => resolveWebSearchSettings(diffra.getSettings().webSearch, process.env);
		const gate = (ctx: ExtensionContext) =>
			evaluateWebSearchGate(settings(), process.env, { model: ctx.model, modelRegistry: ctx.modelRegistry });
		const definition = createWebSearchToolDefinition({
			evaluateGate: gate,
			getMaxPerSession: () => settings().maxPerSession,
			countCall: () => calls++,
		});
		// Registered hidden at load: settings and the session model are known only once the session starts.
		diffra.registerTool({ ...definition, exposure: "hidden" });
		let available = false;

		const sync = async (ctx: ExtensionContext) => {
			const result = await gate(ctx);
			const ready = result.kind === "ready";
			if (ready !== available) {
				available = ready;
				diffra.registerTool({ ...definition, exposure: ready ? "direct" : "hidden" });
				if (!ready) deactivate(diffra);
			}
			if (result.kind === "unavailable" && !result.silent && ctx.hasUI) ctx.ui.notify(result.notice, "warning");
		};

		diffra.on("session_start", async (_event, ctx) => {
			calls = 0;
			await sync(ctx);
		});
		diffra.on("model_select", async (_event, ctx) => sync(ctx));
	};
}

function deactivate(diffra: ExtensionAPI): void {
	const active = diffra.getActiveTools();
	if (active.includes(WEB_SEARCH_TOOL_NAME))
		diffra.setActiveTools(active.filter((name) => name !== WEB_SEARCH_TOOL_NAME));
}

export default createWebSearchExtension();
