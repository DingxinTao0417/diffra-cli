/**
 * LSP code intelligence as an extension: experimental and off by default. The CLI loads it as a
 * built-in extension; SDK users add `createLspExtension()` to their extension factories.
 *
 * When turned on (`--experimental-lsp`, `DIFFRA_ENABLE_LSP=1`, or `tools.lspEnabled` in user
 * settings), the language servers of the project's `.lsp.json` start with the session and the `lsp`
 * tool asks them about code. A repository can declare servers but cannot turn LSP on, and its servers
 * start only in a folder the user explicitly trusted. `/lsp` shows the servers.
 */

import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { ProjectTrustStore } from "../../core/trust-manager.ts";
import { LSP_CONFIG_FILE, loadLspConfig } from "./config.ts";
import { LspServer } from "./server.ts";
import { createLspToolDefinition, LSP_TOOL_NAME } from "./tool.ts";

const FLAG = "experimental-lsp";
const DISABLED_MESSAGE =
	"LSP is off. Turn it on with --experimental-lsp, DIFFRA_ENABLE_LSP=1, or tools.lspEnabled in your user settings.";

/** Create the LSP extension. */
export function createLspExtension(): ExtensionFactory {
	return (diffra) => {
		let enabled = false;
		let servers: LspServer[] = [];
		let notes: string[] = [];

		diffra.registerFlag(FLAG, { description: "Turn on LSP code intelligence (experimental)", type: "boolean" });
		diffra.registerTool({
			...createLspToolDefinition({ enabled: () => enabled, servers: () => servers }),
			defaultActive: false,
		});

		diffra.on("session_start", (_event, ctx) => {
			enabled = lspEnabled(diffra);
			const active = diffra.getActiveTools();
			if (!enabled) {
				if (active.includes(LSP_TOOL_NAME)) diffra.setActiveTools(active.filter((name) => name !== LSP_TOOL_NAME));
				return;
			}
			if (!active.includes(LSP_TOOL_NAME)) diffra.setActiveTools([...active, LSP_TOOL_NAME]);
			const loaded = loadLspConfig(ctx.cwd);
			if (loaded.kind === "error") {
				notes = [`${LSP_CONFIG_FILE} could not be read: ${loaded.message}`];
				return;
			}
			notes = loaded.warnings;
			servers = loaded.servers.map((config) => new LspServer(config, ctx.cwd));
			// Servers are programs a repository names: they run only where the user decided to trust it.
			const trusted = ctx.isProjectTrusted() && new ProjectTrustStore(getAgentDir()).get(ctx.cwd) === true;
			for (const server of servers) {
				if (trusted) {
					void server.start();
				} else {
					server.status = "skipped";
					server.error = `LSP server ${server.config.name} requires trusted workspace, skipping startup. Trust this folder with /trust.`;
				}
			}
		});

		diffra.on("session_shutdown", async () => {
			const running = servers;
			servers = [];
			await Promise.all(running.map((server) => server.stop()));
		});

		diffra.registerCommand("lsp", {
			description: "Show the language servers of this project and their status",
			handler: async (_args, ctx) => {
				if (!enabled) return ctx.ui.notify(DISABLED_MESSAGE, "info");
				if (servers.length === 0) {
					return ctx.ui.notify(
						[`No LSP servers are configured. Add them to ${LSP_CONFIG_FILE} in the project.`, ...notes].join(
							"\n",
						),
						"info",
					);
				}
				const rows = servers.map((server) => [
					server.config.name,
					[server.config.command ?? `${server.config.transport} socket`, ...server.config.args].join(" "),
					server.config.languages.join(", "),
					server.status === "failed" || server.status === "skipped"
						? `${server.status}: ${server.error}`
						: server.status,
				]);
				ctx.ui.notify([table(["Server", "Command", "Languages", "Status"], rows), ...notes].join("\n"), "info");
			},
		});
	};
}

/** `DIFFRA_DISABLE_LSP` wins; then the flag, `DIFFRA_ENABLE_LSP`, and the user's own setting. */
function lspEnabled(diffra: ExtensionAPI): boolean {
	if (isTruthy(process.env.DIFFRA_DISABLE_LSP)) return false;
	if (diffra.getFlag(FLAG) === true || isTruthy(process.env.DIFFRA_ENABLE_LSP)) return true;
	return diffra.getGlobalSettings().tools?.lspEnabled === true;
}

function isTruthy(value: string | undefined): boolean {
	return value !== undefined && ["1", "true", "yes"].includes(value.toLowerCase());
}

function table(header: string[], rows: string[][]): string {
	const widths = header.map((cell, column) => Math.max(cell.length, ...rows.map((row) => row[column].length)));
	const line = (cells: string[]) =>
		cells
			.map((cell, column) => cell.padEnd(widths[column]))
			.join("  ")
			.trimEnd();
	return [line(header), ...rows.map(line)].join("\n");
}

export default createLspExtension();
