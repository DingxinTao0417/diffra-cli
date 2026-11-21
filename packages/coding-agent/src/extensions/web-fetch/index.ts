/**
 * The `web_fetch` tool as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createWebFetchExtension()` to their extension factories. It is active by default.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createWebFetchToolDefinition } from "./fetch-tool.ts";

/** Create the extension that registers `web_fetch`. */
export function createWebFetchExtension(): ExtensionFactory {
	return (diffra) => {
		diffra.registerTool(createWebFetchToolDefinition({ getSettings: () => diffra.getSettings() }));
	};
}

export default createWebFetchExtension();
