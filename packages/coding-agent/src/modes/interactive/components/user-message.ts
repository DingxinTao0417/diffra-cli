import { Container, Markdown, type MarkdownTheme } from "@diffra-ai/tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { diffraBlueVioletAt, diffraBrandText } from "./diffra-logo.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/** Blank lines of the band above and below the text. */
const PADDING_Y = 1;
/** The bar down the band's left edge, before the output padding. */
const EDGE = "▎";
/** Columns of the ❯ prompt and its space, as in the input box, before the text. */
const PROMPT_WIDTH = 2;

/**
 * Component that renders a user message: a band in the user message background with a cyan-to-violet edge and the
 * input box's ❯ prompt.
 */
export class UserMessageComponent extends Container {
	private outputPad: number;
	private markdown: Markdown;
	private bandLines?: { source: readonly string[]; lines: string[] };

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();
		this.outputPad = outputPad;
		// The Markdown colors its own background and the band adds only the side columns: a Box around it would keep a
		// second full-width copy of every line, with identical output.
		this.markdown = new Markdown(
			text,
			0,
			PADDING_Y,
			markdownTheme,
			{
				color: (content: string) => theme.fg("userMessageText", content),
				bgColor: (content: string) => theme.bg("userMessageBg", content),
			},
			{
				preserveOrderedListMarkers: true,
				preserveBackslashEscapes: true,
				transform: createMarkdownTransform("user", () => false, markdownTransformers, messageId, timestamp),
			},
		);
		// A child, so invalidation after theme changes reaches the Markdown's cached lines.
		this.addChild(this.markdown);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.bandLines = undefined;
	}

	override render(width: number): readonly string[] {
		const lines = this.markdown.render(Math.max(1, width - EDGE.length - this.outputPad * 2 - PROMPT_WIDTH));

		// The Markdown's lines are shared across frames; build the band once per change instead of mutating them.
		if (this.bandLines?.source !== lines) {
			const side = " ".repeat(this.outputPad);
			const left = `${side}${" ".repeat(PROMPT_WIDTH)}`;
			const prompt = `${side}${diffraBrandText("❯")} `;
			const right = theme.bg("userMessageBg", side);
			const last = Math.max(1, lines.length - 1);
			const band = lines.map((line, index) => {
				const edge = diffraBlueVioletAt(EDGE, index / last);
				return `${theme.bg("userMessageBg", `${edge}${index === PADDING_Y ? prompt : left}`)}${line}${right}`;
			});
			band[0] = OSC133_ZONE_START + band[0];
			band[band.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + band[band.length - 1];
			this.bandLines = { source: lines, lines: band };
		}
		return this.bandLines.lines;
	}
}
