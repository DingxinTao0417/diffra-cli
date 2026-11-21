/**
 * Titlebar Spinner Extension
 *
 * Shows a braille spinner animation in the terminal title while the agent is working.
 * Uses `ctx.ui.setTitle()` to update the terminal title via the extension API.
 *
 * Usage:
 *   diffra --extension examples/extensions/titlebar-spinner.ts
 */

import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@diffra-ai/cli";

const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function getBaseTitle(diffra: ExtensionAPI): string {
	const cwd = path.basename(process.cwd());
	const session = diffra.getSessionName();
	return session ? `diffra - ${session} - ${cwd}` : `diffra - ${cwd}`;
}

export default function (diffra: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | null = null;
	let frameIndex = 0;

	function stopAnimation(ctx: ExtensionContext) {
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		frameIndex = 0;
		ctx.ui.setTitle(getBaseTitle(diffra));
	}

	function startAnimation(ctx: ExtensionContext) {
		stopAnimation(ctx);
		timer = setInterval(() => {
			const frame = BRAILLE_FRAMES[frameIndex % BRAILLE_FRAMES.length];
			const cwd = path.basename(process.cwd());
			const session = diffra.getSessionName();
			const title = session ? `${frame} diffra - ${session} - ${cwd}` : `${frame} diffra - ${cwd}`;
			ctx.ui.setTitle(title);
			frameIndex++;
		}, 80);
	}

	diffra.on("agent_start", async (_event, ctx) => {
		startAnimation(ctx);
	});

	diffra.on("agent_settled", async (_event, ctx) => {
		stopAnimation(ctx);
	});

	diffra.on("session_shutdown", async (_event, ctx) => {
		stopAnimation(ctx);
	});
}
