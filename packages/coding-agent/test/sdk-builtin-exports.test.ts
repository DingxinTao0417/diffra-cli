import { describe, expect, it } from "vitest";
import { builtInExtensions, initTheme, theme } from "../src/index.ts";

describe("SDK exports for hosts", () => {
	it("exports the built-in extensions the CLI loads", () => {
		const names = builtInExtensions.map((extension) => extension.name);
		expect(names).toEqual(expect.arrayContaining(["approval", "hooks", "mcp", "agents", "todo", "goals"]));
	});

	it("exports the theme that initTheme() sets", () => {
		initTheme();
		expect(theme.fg("accent", "text")).toContain("text");
	});
});
