/**
 * HTML pages as Markdown for the model, converted the way Qwen Code does: turndown with its default
 * options, without scripts, styles, and images.
 */

import TurndownService from "turndown";

// One converter for the process: building it compiles its rules, and converting keeps no state.
let converter: TurndownService | undefined;

/** Markdown of an HTML document. */
export function htmlToMarkdown(html: string): string {
	converter ??= createConverter();
	return converter.turndown(html);
}

function createConverter(): TurndownService {
	const service = new TurndownService();
	// Script and style text, such as hydration data and inline CSS, would use up the size limit.
	service.remove(["script", "style", "noscript"]);
	// One data-URI image can be larger than the whole limit; links keep their URLs.
	service.addRule("drop-images", { filter: "img", replacement: () => "" });
	return service;
}
