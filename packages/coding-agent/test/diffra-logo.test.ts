import type { TuiMouseEvent } from "@diffra-ai/tui";
import { foregroundAnsi, rgbColor, visibleWidth } from "@diffra-ai/tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DIFFRA_LOGO_HEIGHT,
	DIFFRA_LOGO_LINES,
	DIFFRA_LOGO_SWEEP_MS,
	DIFFRA_LOGO_WIDTH,
	diffraBlueVioletText,
	diffraBrandText,
	diffraGradientText,
	diffraLogoLines,
	diffraLogoPixel,
	diffraWordmark,
} from "../src/modes/interactive/components/diffra-logo.ts";
import { BuiltInHeader, formatHeaderLead, type HeaderLayout } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function click(x: number, y: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x + 10,
		screenY: y + 3,
		width: 120,
		height: 20,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

describe("diffra logo", () => {
	beforeEach(() => {
		initTheme("dark");
	});

	it("draws the 47x10 pixel wordmark as five half-block lines", () => {
		expect([DIFFRA_LOGO_WIDTH, DIFFRA_LOGO_HEIGHT, DIFFRA_LOGO_LINES]).toEqual([47, 10, 5]);
		const lines = diffraLogoLines();
		expect(lines).toHaveLength(5);
		for (const line of lines) expect(visibleWidth(line)).toBe(47);
		// The D's top-left corner is a full cell; its stem ends above the shadow row.
		expect(plain(lines[0]!)[0]).toBe("▀");
		expect(plain(lines[4]!)[0]).toBe("▀");
	});

	it("puts a one-pixel shadow below and right of the face", () => {
		expect(diffraLogoPixel(0, 0)).toBeDefined();
		expect(diffraLogoPixel(0, 9)).toBeUndefined();
		expect(diffraLogoPixel(1, 9)).toEqual(diffraLogoPixel(46, 3));
		expect(diffraLogoPixel(46, 0)).toBeUndefined();
	});

	it("brightens the face only while the sweep passes", () => {
		const resting = diffraLogoLines();
		expect(diffraLogoLines(DIFFRA_LOGO_SWEEP_MS / 2)).not.toEqual(resting);
		expect(diffraLogoLines(DIFFRA_LOGO_SWEEP_MS)).toEqual(resting);
		// The shadow never takes part in the sweep.
		expect(diffraLogoPixel(1, 9, DIFFRA_LOGO_SWEEP_MS / 2)).toEqual(diffraLogoPixel(1, 9));
	});

	it("falls back to a one-line DIFFRA wordmark", () => {
		expect(plain(diffraWordmark())).toBe("DIFFRA");
	});

	it("writes brand text in the fixed violet from the middle of the gradient", () => {
		const text = diffraBrandText("v1.2.3");
		expect(plain(text)).toBe("v1.2.3");
		expect(text.endsWith("\x1b[39m")).toBe(true);
		expect(text).not.toBe(theme.fg("accent", "v1.2.3"));
	});

	it("colors gradient text cyan to pink, with darker stops on light backgrounds", () => {
		const color = (r: number, g: number, b: number) => foregroundAnsi(rgbColor(r, g, b), theme.getColorMode());
		const text = diffraGradientText("What's New");
		expect(plain(text)).toBe("What's New");
		expect(text.startsWith(`${color(79, 227, 255)}W`)).toBe(true);
		expect(text.endsWith(`${color(255, 111, 181)}w\x1b[39m`)).toBe(true);
		initTheme("light");
		expect(diffraGradientText("What's New").startsWith(`${color(8, 145, 178)}W`)).toBe(true);
	});

	it("runs rules from cyan to violet", () => {
		const color = (r: number, g: number, b: number) => foregroundAnsi(rgbColor(r, g, b), theme.getColorMode());
		const rule = diffraBlueVioletText("───");
		expect(plain(rule)).toBe("───");
		expect(rule.startsWith(`${color(79, 227, 255)}─`)).toBe(true);
		expect(rule.endsWith(`${color(167, 139, 250)}─\x1b[39m`)).toBe(true);
	});
});

describe("startup header", () => {
	const hints = ["esc interrupt", "ctrl+c clear/exit", "/ commands", "ctrl+o more", "extra one", "extra two"];

	beforeEach(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("puts the logo alone, then a blank line and the version with the hints on one line", () => {
		const layout: HeaderLayout = { logo: true, width: 118, sweepMs: undefined };
		const lines = formatHeaderLead(layout, "v1.2.3", hints, " · ").split("\n");
		expect(lines).toHaveLength(DIFFRA_LOGO_LINES + 2);
		for (const line of lines.slice(0, DIFFRA_LOGO_LINES)) expect(visibleWidth(line)).toBe(DIFFRA_LOGO_WIDTH);
		expect(lines.slice(DIFFRA_LOGO_LINES).map(plain)).toEqual([
			"",
			"v1.2.3 · esc interrupt · ctrl+c clear/exit · / commands · ctrl+o more · extra one · extra two",
		]);
		// The version keeps the logo's violet instead of the theme accent, which follows the terminal's palette.
		expect(lines[DIFFRA_LOGO_LINES + 1]!.startsWith(diffraBrandText("v1.2.3"))).toBe(true);
	});

	it("wraps the version and hints between hints, never inside one", () => {
		const layout: HeaderLayout = { logo: true, width: 40, sweepMs: undefined };
		const info = formatHeaderLead(layout, "v1.2.3", hints, " · ")
			.split("\n")
			.slice(DIFFRA_LOGO_LINES + 1);
		expect(info.map(plain)).toEqual([
			"v1.2.3 · esc interrupt",
			"ctrl+c clear/exit · / commands",
			"ctrl+o more · extra one · extra two",
		]);
		for (const line of info) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
	});

	it("lists the expanded hints one per line below the version", () => {
		const layout: HeaderLayout = { logo: true, width: 118, sweepMs: undefined };
		const lines = formatHeaderLead(layout, "v1.2.3", hints.slice(0, 2), "\n").split("\n");
		expect(lines.slice(DIFFRA_LOGO_LINES).map(plain)).toEqual(["", "v1.2.3", "esc interrupt", "ctrl+c clear/exit"]);
	});

	it("starts with the wordmark line without the logo", () => {
		const layout: HeaderLayout = { logo: false, width: 60, sweepMs: undefined };
		expect(formatHeaderLead(layout, "v1.2.3", hints.slice(0, 2), " · ").split("\n").map(plain)).toEqual([
			"DIFFRA v1.2.3",
			"esc interrupt · ctrl+c clear/exit",
		]);
	});

	function createHeader(logoSupported = true) {
		return new BuiltInHeader(
			(layout) => formatHeaderLead(layout, "v1.2.3", hints.slice(0, 4), " · "),
			(layout) => formatHeaderLead(layout, "v1.2.3", hints, "\n"),
			logoSupported,
			false,
			1,
			0,
		);
	}

	it("shows the logo from 80 columns and the wordmark below that, without wrapping", () => {
		const header = createHeader();
		const wide = header.render(80);
		expect(wide).toHaveLength(DIFFRA_LOGO_LINES + 2);
		for (const line of wide) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		const narrow = header.render(79);
		expect(plain(narrow[0]!).trim()).toBe("DIFFRA v1.2.3");
		expect(
			createHeader(false)
				.render(120)
				.map((line) => plain(line).trim())[0],
		).toBe("DIFFRA v1.2.3");
	});

	it("plays the easter egg only for clicks on the logo", () => {
		const header = createHeader();
		const onLogoClick = vi.fn();
		header.onLogoClick = onLogoClick;
		header.render(120);
		expect(header.handleMouse(click(1, 0))).toEqual({ handled: true });
		expect(onLogoClick).toHaveBeenCalledWith(11, 3);
		expect(header.handleMouse(click(47, 4))).toEqual({ handled: true });
		expect(header.handleMouse(click(0, 0))).toBeUndefined();
		expect(header.handleMouse(click(48, 0))).toBeUndefined();
		expect(header.handleMouse(click(1, 5))).toBeUndefined();
		header.render(70);
		expect(header.handleMouse(click(1, 0))).toBeUndefined();
	});

	it("sweeps the logo once after it is first shown", () => {
		vi.useFakeTimers();
		const header = createHeader();
		const requestFrame = vi.fn();
		header.requestSweepFrame = requestFrame;
		const resting = header.render(120).join("\n");
		vi.advanceTimersByTime(DIFFRA_LOGO_SWEEP_MS / 2);
		expect(header.render(120).join("\n")).not.toBe(resting);
		vi.advanceTimersByTime(DIFFRA_LOGO_SWEEP_MS);
		expect(header.render(120).join("\n")).toBe(resting);
		const frames = requestFrame.mock.calls.length;
		vi.advanceTimersByTime(DIFFRA_LOGO_SWEEP_MS);
		expect(requestFrame).toHaveBeenCalledTimes(frames);
	});
});
