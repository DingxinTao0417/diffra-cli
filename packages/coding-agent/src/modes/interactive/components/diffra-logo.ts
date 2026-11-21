import {
	backgroundAnsi,
	type Color,
	foregroundAnsi,
	isAppleTerminalSession,
	mixColors,
	rgbColor,
} from "@diffra-ai/tui";
import { theme } from "../theme/theme.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

const WORD = "DIFFRA";
const GLYPH_ROWS = 9;
/** Heavy glyphs with 2-pixel strokes. One empty column separates letters. */
const GLYPHS: Record<string, readonly string[]> = {
	D: ["XXXXXX.", "XXXXXXX", "XX...XX", "XX...XX", "XX...XX", "XX...XX", "XX...XX", "XXXXXXX", "XXXXXX."],
	I: ["XXXXXX", "XXXXXX", "..XX..", "..XX..", "..XX..", "..XX..", "..XX..", "XXXXXX", "XXXXXX"],
	F: ["XXXXXXX", "XXXXXXX", "XX.....", "XX.....", "XXXXXX.", "XXXXXX.", "XX.....", "XX.....", "XX....."],
	R: ["XXXXXX.", "XXXXXXX", "XX...XX", "XX...XX", "XXXXXXX", "XXXXXX.", "XX..XX.", "XX...XX", "XX...XX"],
	A: [".XXXXX.", "XXXXXXX", "XX...XX", "XX...XX", "XXXXXXX", "XXXXXXX", "XX...XX", "XX...XX", "XX...XX"],
};

function buildFace(): boolean[][] {
	const rows: boolean[][] = Array.from({ length: GLYPH_ROWS }, () => []);
	[...WORD].forEach((letter, index) => {
		GLYPHS[letter]!.forEach((line, row) => {
			if (index > 0) rows[row]!.push(false);
			for (const pixel of line) rows[row]!.push(pixel === "X");
		});
	});
	return rows;
}

const FACE = buildFace();
const FACE_WIDTH = FACE[0]!.length;

/** Logo size in pixels: the face plus a one-pixel shadow to the bottom right. */
export const DIFFRA_LOGO_WIDTH = FACE_WIDTH + 1;
export const DIFFRA_LOGO_HEIGHT = GLYPH_ROWS + 1;
/** Terminal lines of the half-block logo: two pixels per cell. */
export const DIFFRA_LOGO_LINES = DIFFRA_LOGO_HEIGHT / 2;
/** Duration of the highlight that sweeps across the logo once at startup. */
export const DIFFRA_LOGO_SWEEP_MS = 1200;

/**
 * The brand colors stay fixed across themes and follow the terminal's color mode: the face runs diagonally from cyan
 * through violet to pink, over a deep indigo shadow.
 */
const GRADIENT = [rgbColor(79, 227, 255), rgbColor(167, 139, 250), rgbColor(255, 111, 181)];
/** The gradient for text and rules on light backgrounds, where the logo's pastel cyan is unreadable. */
const LIGHT_GRADIENT = [rgbColor(8, 145, 178), rgbColor(124, 58, 237), rgbColor(219, 39, 119)];
const SHADOW = rgbColor(59, 47, 122);
const WHITE = rgbColor(255, 255, 255);
/** Largest diagonal position (column + 2 * row) of a face pixel. */
const DIAGONAL_SPAN = FACE_WIDTH - 1 + (GLYPH_ROWS - 1) * 2;
/** Half width of the sweep highlight, in diagonal positions. */
const SWEEP_BAND = 6;

function gradientAt(position: number, stops: readonly Color[] = GRADIENT): Color {
	const scaled = Math.min(Math.max(position, 0), 1) * (stops.length - 1);
	const index = Math.min(Math.floor(scaled), stops.length - 2);
	return mixColors(stops[index]!, stops[index + 1]!, scaled - index, "srgb");
}

/**
 * Color of one logo pixel, or undefined where the logo is empty. `sweepMs` is the time into the startup sweep; the
 * highlight brightens the face where it passes.
 */
export function diffraLogoPixel(column: number, row: number, sweepMs?: number): Color | undefined {
	if (FACE[row]?.[column]) {
		const diagonal = column + row * 2;
		const color = gradientAt(diagonal / DIAGONAL_SPAN);
		if (sweepMs === undefined) return color;
		const center = -SWEEP_BAND + (sweepMs / DIFFRA_LOGO_SWEEP_MS) * (DIAGONAL_SPAN + 2 * SWEEP_BAND);
		const glow = Math.max(0, 1 - Math.abs(diagonal - center) / SWEEP_BAND);
		return glow > 0 ? mixColors(color, WHITE, glow * 0.85, "srgb") : color;
	}
	return FACE[row - 1]?.[column - 1] ? SHADOW : undefined;
}

/** The logo as half-block lines, {@link DIFFRA_LOGO_WIDTH} cells wide. */
export function diffraLogoLines(sweepMs?: number): string[] {
	const mode = theme.getColorMode();
	const lines: string[] = [];
	for (let line = 0; line < DIFFRA_LOGO_LINES; line++) {
		let text = "";
		for (let column = 0; column < DIFFRA_LOGO_WIDTH; column++) {
			const top = diffraLogoPixel(column, line * 2, sweepMs);
			const bottom = diffraLogoPixel(column, line * 2 + 1, sweepMs);
			if (top && bottom) text += `${foregroundAnsi(top, mode)}${backgroundAnsi(bottom, mode)}▀${RESET}`;
			else if (top) text += `${foregroundAnsi(top, mode)}▀${RESET}`;
			else if (bottom) text += `${foregroundAnsi(bottom, mode)}▄${RESET}`;
			else text += " ";
		}
		lines.push(text);
	}
	return lines;
}

/**
 * Whether the terminal renders the half-block logo correctly. Apple Terminal draws gaps between rows and
 * misaligns the half blocks, so it gets the text wordmark instead.
 */
export function supportsDiffraLogo(): boolean {
	return !isAppleTerminalSession();
}

/**
 * `text` in the brand violet from the middle of the logo gradient. Unlike theme colors, which the system theme takes
 * from the terminal's palette, it looks the same in every terminal.
 */
export function diffraBrandText(text: string): string {
	return `${foregroundAnsi(GRADIENT[1]!, theme.getColorMode())}${text}\x1b[39m`;
}

/** `text` with its characters running through the whole logo gradient: cyan, violet, pink. */
export function diffraGradientText(text: string): string {
	return paintGradient(text, 1);
}

/** `text` running through the cyan-to-violet half of the logo gradient, for rules and borders. */
export function diffraBlueVioletText(text: string): string {
	return paintGradient(text, 0.5);
}

/** `text` in one color of the cyan-to-violet half of the logo gradient: `position` 0 is cyan and 1 violet. */
export function diffraBlueVioletAt(text: string, position: number): string {
	return `${foregroundAnsi(gradientAt(position * 0.5, textStops()), theme.getColorMode())}${text}\x1b[39m`;
}

/** Each character of `text` along the gradient from its start to `end` (0-1), in the stops for the background. */
function paintGradient(text: string, end: number): string {
	const mode = theme.getColorMode();
	const stops = textStops();
	const characters = [...text];
	const last = Math.max(1, characters.length - 1);
	const painted = characters.map(
		(character, index) => `${foregroundAnsi(gradientAt((index / last) * end, stops), mode)}${character}`,
	);
	return `${painted.join("")}\x1b[39m`;
}

function textStops(): readonly Color[] {
	return theme.appearance === "light" ? LIGHT_GRADIENT : GRADIENT;
}

/** Text fallback for the logo: bold "DIFFRA" with each letter in the logo gradient. */
export function diffraWordmark(): string {
	const mode = theme.getColorMode();
	const letters = [...WORD].map(
		(letter, index) => `${foregroundAnsi(gradientAt(index / (WORD.length - 1)), mode)}${letter}`,
	);
	return `${BOLD}${letters.join("")}${RESET}`;
}
