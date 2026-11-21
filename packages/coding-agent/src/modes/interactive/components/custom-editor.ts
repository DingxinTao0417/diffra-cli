import { Editor, type EditorOptions, type EditorTheme, type TUI, truncateToWidth, visibleWidth } from "@diffra-ai/tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import { diffraBrandText, diffraGradientText } from "./diffra-logo.ts";
import type { StatusIndicator } from "./status-indicator.ts";

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
	/** Draw the input as a rounded box: the diffra name or the working status on top, a ❯ prompt, a bottom label. */
	framed?: boolean;
};

/** A label in a top border, with a shorter form for when the full one does not fit. */
interface BorderLabel {
	full(maxWidth: number): string;
	compact(maxWidth: number): string;
}

/** Columns the frame takes on each side: "│ ❯ " on the left, "   │" on the right. */
const FRAME_PADDING = 4;
/** Narrower terminals get the plain rules: the frame and the prompt would crowd out the text. */
const MIN_FRAMED_WIDTH = 20;

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private workingStatusIndicator: StatusIndicator | undefined;
	private bottomLabel: (() => string) | undefined;
	private readonly framePadding: number;
	public readonly embedWorkingStatus: boolean;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		const framePadding = options?.framed ? FRAME_PADDING : 0;
		super(tui, theme, { ...options, paddingX: (options?.paddingX ?? 0) + framePadding });
		this.keybindings = keybindings;
		this.framePadding = framePadding;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	/** Set the text shown at the right of a framed editor's bottom border, read on every render. */
	setBottomLabel(label: () => string): void {
		this.bottomLabel = label;
	}

	/** Whether the editor draws its frame, and with it the bottom label, at this width. */
	isFramed(width: number): boolean {
		return this.framePadding > 0 && width >= MIN_FRAMED_WIDTH;
	}

	/** The padding inside the frame, as configured: the frame's own columns are not part of it. */
	override getPaddingX(): number {
		return super.getPaddingX() - this.framePadding;
	}

	override setPaddingX(padding: number): void {
		super.setPaddingX(padding + this.framePadding);
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const indicator = this.embedWorkingStatus ? this.workingStatusIndicator : undefined;
		if (!this.isFramed(width)) {
			const status: BorderLabel | undefined = indicator && {
				full: (maxWidth) => indicator.renderInBorder(maxWidth),
				compact: (maxWidth) => indicator.renderSpinnerInBorder(maxWidth),
			};
			return this.renderTopRule(width, hiddenLineCount, "── ", status);
		}
		// The working status takes the name's place while it runs.
		const label: BorderLabel = {
			full: (maxWidth) => indicator?.renderInBorder(maxWidth) || diffraGradientText("diffra"),
			compact: (maxWidth) => indicator?.renderSpinnerInBorder(maxWidth) ?? "",
		};
		return `${this.borderColor("╭")}${this.renderTopRule(width - 2, hiddenLineCount, "─ ", label)}${this.borderColor("╮")}`;
	}

	/**
	 * A top rule with `label` after `lead` and the scroll indicator centered. The label gives way to its compact form
	 * when both do not fit.
	 */
	private renderTopRule(width: number, hiddenLineCount: number, lead: string, label: BorderLabel | undefined): string {
		if (!label || width <= 0) return super.renderTopBorder(width, hiddenLineCount);

		const leadWidth = visibleWidth(lead);
		let text = label.full(Math.max(1, width - leadWidth - 2));
		let textWidth = visibleWidth(text);
		if (textWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

		const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
		const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
		const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
		const canFitOverflow = () =>
			overflowLabel !== undefined &&
			overflowLabelWidth + 2 <= width &&
			overflowStart - (leadWidth + textWidth + 1) >= 1;

		if (overflowLabel && !canFitOverflow()) {
			text = label.compact(width);
			textWidth = visibleWidth(text);
		}

		if (canFitOverflow()) {
			const leftBlockWidth = leadWidth + textWidth + 1;
			return (
				this.borderColor(lead) +
				text +
				this.borderColor(
					` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
				)
			);
		}

		if (width >= leadWidth + textWidth + 2) {
			return this.borderColor(lead) + text + this.borderColor(` ${"─".repeat(width - leadWidth - textWidth - 1)}`);
		}

		text = label.compact(width);
		textWidth = visibleWidth(text);
		const prefixWidth = Math.min(leadWidth, Math.max(0, width - textWidth));
		return (
			this.borderColor("─".repeat(prefixWidth)) +
			text +
			this.borderColor("─".repeat(Math.max(0, width - prefixWidth - textWidth)))
		);
	}

	protected override renderContentLine(line: string, width: number, row: number): string {
		if (!this.isFramed(width)) return line;
		const prompt = row === 0 ? diffraBrandText("❯") : " ";
		// The padding arrives as plain spaces, so the frame can take the first four columns and the last.
		return `${this.borderColor("│")} ${prompt} ${line.slice(FRAME_PADDING, -1)}${this.borderColor("│")}`;
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		if (!this.isFramed(width)) return super.renderBottomBorder(width, hiddenLineCount);
		const innerWidth = width - 2;
		// The label sits at the right as " label ─" and is cut before it can crowd out the scroll indicator.
		const reserved = (hiddenLineCount > 0 ? visibleWidth(` ↓ ${hiddenLineCount} more `) : 0) + 4;
		const maxLabelWidth = innerWidth - reserved - 3;
		const label = maxLabelWidth >= 6 ? truncateToWidth(this.bottomLabel?.() ?? "", maxLabelWidth, "…") : "";
		const tail = label ? ` ${label} ${this.borderColor("─")}` : "";
		return (
			this.borderColor("╰") +
			super.renderBottomBorder(innerWidth - visibleWidth(tail), hiddenLineCount) +
			tail +
			this.borderColor("╯")
		);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Selection page keys move an open autocomplete menu before app actions run.
		// This lets users bind Ctrl+V even though it pastes images by default.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
		) {
			super.handleInput(data);
			return;
		}

		// Check for clipboard paste keybinding
		if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			this.keybindings.matches(data, "tui.editor.historyPrevious") ||
			this.keybindings.matches(data, "tui.editor.historyNext")
		) {
			super.handleInput(data);
			return;
		}

		// Check all other app actions
		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && this.keybindings.matches(data, action)) {
				handler();
				return;
			}
		}

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
