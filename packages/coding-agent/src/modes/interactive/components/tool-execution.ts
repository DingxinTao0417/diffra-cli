import {
	type Component,
	Container,
	dispatchMouseEvent,
	getCapabilities,
	Image,
	MouseRegion,
	Spacer,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	visibleWidth,
} from "@diffra-ai/tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import {
	formatToolCallWithArgs,
	formatToolDuration,
	getTextOutput as getRenderedTextOutput,
} from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { type ToolStatus, toolStatusMarker } from "./tool-status.ts";

const FALLBACK_PREVIEW_LINES = 10;
/** Columns of the status dot and its space before a call's first line. */
const MARKER_WIDTH = 2;
/** Columns of the "  ⎿ " the result hangs from. */
const RESULT_INDENT = 4;

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

/** A part of a row as last drawn: where its lines start and which of the component's lines they show. */
interface DrawnPart {
	component: Component;
	top: number;
	count: number;
	skipped: number;
	height: number;
	width: number;
	left: number;
}

/**
 * A tool row: the call after a status dot with the duration after its last line, and the result hanging under ⎿.
 * The blank lines renderers put around their parts for the old panel layout are left out.
 */
class ToolRow implements Component {
	call: Component | undefined;
	result: Component | undefined;
	status: ToolStatus = "running";
	duration: string | undefined;
	outputPad = 1;
	private drawn: DrawnPart[] = [];
	// Tool output can run to many thousands of lines, so the prefixed copy is rebuilt only when an input changes.
	private cache?: { key: string; call?: readonly string[]; result?: readonly string[]; lines: string[] };

	invalidate(): void {
		this.cache = undefined;
		this.call?.invalidate();
		this.result?.invalidate();
	}

	render(width: number): string[] {
		const tail = this.duration ? `  ${theme.fg("dim", this.duration)}` : "";
		const callWidth = Math.max(1, width - this.outputPad * 2 - MARKER_WIDTH - visibleWidth(tail));
		const resultWidth = Math.max(1, width - this.outputPad * 2 - RESULT_INDENT);
		const callLines = this.call?.render(callWidth);
		const resultLines = this.result?.render(resultWidth);
		const key = `${width}|${this.status}|${this.duration ?? ""}|${this.outputPad}`;
		if (this.cache?.key === key && this.cache.call === callLines && this.cache.result === resultLines) {
			return this.cache.lines;
		}

		const pad = " ".repeat(this.outputPad);
		const lines: string[] = [];
		this.drawn = [];
		if (this.call && callLines) {
			const first = `${pad}${toolStatusMarker(this.status)} `;
			const rest = pad + " ".repeat(MARKER_WIDTH);
			this.drawPart(this.call, callLines, callWidth, this.outputPad + MARKER_WIDTH, [first, rest], tail, lines);
		}
		if (this.result && resultLines) {
			const first = `${pad}${theme.fg("dim", "  ⎿ ")}`;
			const rest = pad + " ".repeat(RESULT_INDENT);
			this.drawPart(this.result, resultLines, resultWidth, this.outputPad + RESULT_INDENT, [first, rest], "", lines);
		}
		this.cache = { key, call: callLines, result: resultLines, lines };
		return lines;
	}

	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const part = this.drawn.find(({ top, count }) => event.y >= top && event.y < top + count);
		if (!part) return undefined;
		return dispatchMouseEvent(part.component, {
			...event,
			x: event.x - part.left,
			y: event.y - part.top + part.skipped,
			width: part.width,
			height: part.height,
		});
	}

	/** Append a part's lines without its blank edges: `prefixes` go before its first and later lines, `suffix` after its last. */
	private drawPart(
		component: Component,
		rendered: readonly string[],
		width: number,
		left: number,
		prefixes: [string, string],
		suffix: string,
		lines: string[],
	): void {
		const isBlank = (line: string) => stripTerminalSequences(line).trim() === "";
		let start = 0;
		let end = rendered.length;
		while (start < end && isBlank(rendered[start]!)) start++;
		while (end > start && isBlank(rendered[end - 1]!)) end--;
		this.drawn.push({
			component,
			top: lines.length,
			count: end - start,
			skipped: start,
			height: rendered.length,
			width,
			left,
		});
		for (let index = start; index < end; index++) {
			const line = rendered[index]!;
			const prefix = index === start ? prefixes[0] : prefixes[1];
			// Text pads lines to its width; the suffix follows the text itself.
			lines.push(prefix + (suffix && index === end - 1 ? line.replace(/\s+$/u, "") + suffix : line));
		}
	}
}

export class ToolExecutionComponent extends Container {
	private row = new ToolRow();
	private contentText: Text;
	private contentTextRegion: MouseRegion;
	private selfRenderContainer: Container;
	private contentHeight = 0;
	/** The last lines returned without images, reused while the shell returns the same lines. */
	private renderedLines?: { content: readonly string[]; lines: string[] };
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError: boolean;
		details?: any;
		durationMs?: number;
	};
	private hideComponent = false;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		// The row draws renderer-based tools and the generic fallback for tools without a definition.
		// selfRenderContainer is used when the tool renders its own framing.
		this.contentText = new Text("", 0, 0);
		this.contentTextRegion = this.createResultRegion(this.contentText);
		this.selfRenderContainer = new Container();
		// A child, so that invalidation reaches the renderers' components.
		this.addChild(this.isSelfRendered() ? this.selfRenderContainer : this.row);

		this.updateDisplay();
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		return this.toolDefinition?.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		return this.toolDefinition?.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		return this.toolDefinition?.renderShell ?? "default";
	}

	private isSelfRendered(): boolean {
		return this.hasRendererDefinition() && this.getRenderShell() === "self";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		}
		return new Text(text, 0, 0);
	}

	private createResultRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		this.args = args;
		this.argsPending = true;
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		this.result = result;
		this.isPartial = isPartial;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	override render(width: number): readonly string[] {
		if (this.argsPending) this.updateDisplay();
		if (this.hideComponent) {
			return [];
		}

		const contentLines = this.isSelfRendered() ? this.selfRenderContainer.render(width) : this.row.render(width);
		this.contentHeight = contentLines.length;
		if (contentLines.length === 0 && this.imageComponents.length === 0) {
			return [];
		}
		const withoutImages = this.imageComponents.length === 0;
		if (withoutImages && this.renderedLines?.content === contentLines) {
			return this.renderedLines.lines;
		}

		const lines: string[] = [];
		if (contentLines.length > 0) {
			lines.push("");
			// Append in a loop: spreading hundreds of thousands of wrapped lines exceeds V8's argument limit.
			for (const line of contentLines) lines.push(line);
		}
		for (let i = 0; i < this.imageComponents.length; i++) {
			const spacer = this.imageSpacers[i];
			if (spacer) {
				lines.push(...spacer.render(width));
			}
			const imageComponent = this.imageComponents[i];
			if (imageComponent) {
				lines.push(...imageComponent.render(width));
			}
		}
		this.renderedLines = withoutImages ? { content: contentLines, lines } : undefined;
		return lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (event.y <= 0 || event.y > this.contentHeight) return undefined;
		const shell = this.isSelfRendered() ? this.selfRenderContainer : this.row;
		return shell.handleMouse({
			...event,
			y: event.y - 1,
			height: this.contentHeight,
		});
	}

	private updateDisplay(): void {
		this.argsPending = false;
		this.row.outputPad = this.outputPad;
		this.row.status = this.isPartial ? "running" : this.result?.isError ? "failed" : "succeeded";
		this.row.duration =
			!this.isPartial && this.result?.durationMs !== undefined
				? formatToolDuration(this.result.durationMs)
				: undefined;

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const parts: Component[] = [];
			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				parts.push(this.createResultRegion(this.createCallFallback()));
				hasContent = true;
			} else {
				try {
					const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
					this.callRendererComponent = component;
					parts.push(this.createResultRegion(component));
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					parts.push(this.createResultRegion(this.createCallFallback()));
					hasContent = true;
				}
			}

			if (this.result) {
				const resultRenderer = this.getResultRenderer();
				if (!resultRenderer) {
					const component = this.createResultFallback();
					if (component) {
						parts.push(this.createResultRegion(component));
						hasContent = true;
					}
				} else {
					try {
						const component = resultRenderer(
							{ content: this.result.content as any, details: this.result.details },
							{ expanded: this.expanded, isPartial: this.isPartial },
							theme,
							this.getRenderContext(this.resultRendererComponent),
						);
						this.resultRendererComponent = component;
						parts.push(this.createResultRegion(component));
						hasContent = true;
					} catch {
						this.resultRendererComponent = undefined;
						const component = this.createResultFallback();
						if (component) {
							parts.push(this.createResultRegion(component));
							hasContent = true;
						}
					}
				}
			}

			if (this.isSelfRendered()) {
				this.selfRenderContainer.clear();
				for (const part of parts) this.selfRenderContainer.addChild(part);
			} else {
				[this.row.call, this.row.result] = parts;
			}
		} else {
			this.contentText.setText(this.formatToolExecution());
			this.row.call = this.contentTextRegion;
			this.row.result = undefined;
			hasContent = true;
		}

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
