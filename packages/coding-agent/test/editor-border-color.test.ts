import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadThemeFromPath } from "../src/modes/interactive/theme/theme.ts";

const themeDir = join(dirname(fileURLToPath(import.meta.url)), "../src/modes/interactive/theme");

describe("input box border", () => {
	it.each([
		["dark", "\x1b[38;2;108;118;123m"],
		["light", "\x1b[38;2;194;200;202m"],
	])("is the thinking-off gray in the %s theme", (name, gray) => {
		const theme = loadThemeFromPath(join(themeDir, `${name}.json`), "truecolor");
		expect(theme.getEditorBorderColor()("─").startsWith(gray)).toBe(true);
		expect(theme.getEditorBorderColor()("─")).toBe(theme.getThinkingBorderColor("off")("─"));
	});
});
