import { stripTerminalSequences as stripAnsi, type TUI, type TuiMouseEvent, visibleWidth } from "@diffra-ai/tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { WorkingStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { getEditorTheme, initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

const tui = { requestRender: vi.fn(), terminal: { rows: 10 } } as unknown as TUI;

function framedEditor(paddingX = 0): CustomEditor {
	return new CustomEditor(tui, getEditorTheme(), KeybindingsManager.create(), {
		framed: true,
		embedWorkingStatus: true,
		paddingX,
	});
}

function click(x: number, y: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width: 40,
		height: 10,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

describe("framed editor", () => {
	beforeEach(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("draws a rounded box with the diffra name, a prompt, and the bottom label", () => {
		const editor = framedEditor();
		editor.setBottomLabel(() => "model • high · 3%");
		editor.setText("hello\nworld");

		const lines = editor.render(40);

		expect(lines.map((line) => visibleWidth(line))).toEqual([40, 40, 40, 40]);
		const plain = lines.map(stripAnsi);
		expect(plain[0]).toBe(`╭─ diffra ${"─".repeat(29)}╮`);
		expect(plain[1]).toBe(`│ ❯ hello${" ".repeat(30)}│`);
		expect(plain[2]).toMatch(/^│ {3}world +│$/);
		expect(plain[3]).toBe(`╰${"─".repeat(18)} model • high · 3% ─╯`);
	});

	it("shows the working status in place of the name", () => {
		vi.useFakeTimers();
		const editor = framedEditor();
		const indicator = new WorkingStatusIndicator(tui, "Working");
		editor.setWorkingStatusIndicator(indicator);

		expect(stripAnsi(editor.render(40)[0]!)).toBe(`╭─ ⠋ Working ${"─".repeat(26)}╮`);
		indicator.dispose();
	});

	it("keeps the scroll indicators inside the frame and cuts the label before them", () => {
		const editor = framedEditor();
		editor.setBottomLabel(() => "a-very-long-model-name • xhigh · 99.9%/1M (auto)");
		editor.setText(Array.from({ length: 8 }, (_, index) => `line ${index}`).join("\n"));
		for (let press = 0; press < 7; press++) editor.handleInput("\x1b[A");

		const lines = editor.render(40).map(stripAnsi);
		const top = lines[0]!;
		const bottom = lines.at(-1)!;

		expect(top.startsWith("╭─ diffra")).toBe(true);
		expect(bottom).toContain("↓ 3 more");
		expect(bottom).toContain("…");
		expect(bottom.endsWith("─╯")).toBe(true);
		expect(visibleWidth(bottom)).toBe(40);
	});

	it("falls back to plain rules on narrow terminals", () => {
		const editor = framedEditor();
		editor.setBottomLabel(() => "model");
		editor.setText("hi");

		const lines = editor.render(19).map(stripAnsi);

		expect(editor.isFramed(19)).toBe(false);
		expect(lines[0]).toBe("─".repeat(19));
		expect(lines[1]).not.toContain("│");
		expect(lines.at(-1)).toBe("─".repeat(19));
	});

	it("reports and takes the padding inside the frame", () => {
		const editor = framedEditor(2);
		editor.setText("hi");

		expect(editor.getPaddingX()).toBe(2);
		expect(stripAnsi(editor.render(40)[1]!).startsWith("│ ❯   hi")).toBe(true);
		editor.setPaddingX(0);
		expect(editor.getPaddingX()).toBe(0);
		expect(stripAnsi(editor.render(40)[1]!).startsWith("│ ❯ hi")).toBe(true);
	});

	it("draws the whole frame in the border color, green in bash mode", () => {
		const editor = framedEditor();
		editor.borderColor = theme.getBashModeBorderColor();
		const bash = theme.getFgAnsi("bashMode");

		const lines = editor.render(40);

		expect(lines[0]!.startsWith(`${bash}╭`)).toBe(true);
		expect(lines[1]!.startsWith(`${bash}│`)).toBe(true);
		expect(lines.at(-1)!.startsWith(`${bash}╰`)).toBe(true);
	});

	it("places the cursor where a click lands after the prompt", () => {
		const editor = framedEditor();
		editor.setText("hello");
		editor.render(40);

		editor.handleMouse(click(6, 1));

		expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
	});
});
