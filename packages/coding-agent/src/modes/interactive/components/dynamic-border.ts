import type { Component } from "@diffra-ai/tui";
import { diffraBlueVioletText } from "./diffra-logo.ts";

/**
 * Dynamic border component that adjusts to viewport width. By default it runs from the brand cyan to violet.
 *
 * Note: When used from extensions loaded via jiti, the global `theme` may be undefined
 * because jiti creates a separate module cache. Always pass an explicit color
 * function when using DynamicBorder in components exported for extension use.
 */
export class DynamicBorder implements Component {
	private color: (str: string) => string;

	constructor(color: (str: string) => string = diffraBlueVioletText) {
		this.color = color;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number): string[] {
		return [this.color("─".repeat(Math.max(1, width)))];
	}
}
