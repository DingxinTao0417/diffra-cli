/**
 * HTML to readable Markdown-like text for `web_fetch`: headings, paragraphs, lists, links, and code
 * keep their structure; scripts, styles, images, and the rest of the markup are dropped.
 */

const DROPPED_ELEMENTS = ["script", "style", "noscript", "template", "svg", "iframe", "head"];
const BLOCK_TAGS =
	"address|article|aside|blockquote|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|header|main|nav|ol|p|section|summary|table|tbody|thead|tfoot|tr|ul";

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	copy: "©",
	reg: "®",
	trade: "™",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	bull: "•",
	middot: "·",
	laquo: "«",
	raquo: "»",
};

/** Convert an HTML document or fragment to text. */
export function htmlToText(html: string): string {
	const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
	let text = html.replace(/<!--[\s\S]*?-->/g, "");
	for (const tag of DROPPED_ELEMENTS) {
		text = text.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "");
	}
	// Preformatted blocks keep their whitespace, so they are cut out before whitespace is collapsed.
	const preBlocks: string[] = [];
	text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_match, body: string) => {
		preBlocks.push(decodeEntities(body.replace(/<[^>]+>/g, "")).replace(/\n+$/, ""));
		return `<div>\uE000${preBlocks.length - 1}\uE000</div>`;
	});
	text = text
		.replace(/\s+/g, " ")
		.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_match, level: string, body: string) => {
			return `\n\n${"#".repeat(Number(level))} ${body.trim()}\n\n`;
		})
		.replace(/<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi, formatLink)
		.replace(/<img\b[^>]*>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<hr\b[^>]*>/gi, "\n\n---\n\n")
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/li\s*>/gi, "")
		.replace(/<(?:th|td)\b[^>]*>/gi, " | ")
		.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_match, body: string) => `\`${body.trim()}\``)
		.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)\s*>/gi, (_match, body: string) =>
			body.trim() ? `**${body.trim()}**` : "",
		)
		.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)\s*>/gi, (_match, body: string) =>
			body.trim() ? `_${body.trim()}_` : "",
		)
		.replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n\n")
		.replace(/<[^>]+>/g, "");
	text = decodeEntities(text)
		.split("\n")
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/\uE000(\d+)\uE000/g, (_match, index: string) => `\`\`\`\n${preBlocks[Number(index)]}\n\`\`\``)
		.trim();
	const heading = title ? decodeEntities(title.replace(/\s+/g, " ")).trim() : "";
	return heading && !text.startsWith(`# ${heading}`) ? `# ${heading}\n\n${text}` : text;
}

function formatLink(
	_match: string,
	doubleQuoted: string | undefined,
	singleQuoted: string | undefined,
	bare: string | undefined,
	body: string,
): string {
	const href = decodeEntities(doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
	const label = body.replace(/<[^>]+>/g, "").trim();
	if (!label) return "";
	if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:")) return label;
	return `[${label}](${href})`;
}

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
		if (entity[0] === "#") {
			const code =
				entity[1] === "x" || entity[1] === "X" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
	});
}
