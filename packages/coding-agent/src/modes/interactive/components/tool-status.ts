// The status dot that starts every tool row: running, succeeded, or failed.
import { theme } from "../theme/theme.ts";
import { diffraBrandText } from "./diffra-logo.ts";

/** Where a tool call stands, shown by the dot before its title. */
export type ToolStatus = "running" | "succeeded" | "failed";

/** The dot before a tool's title: a violet half circle while it runs, green or red once it has finished. */
export function toolStatusMarker(status: ToolStatus): string {
	switch (status) {
		case "running":
			return diffraBrandText("◐");
		case "succeeded":
			return theme.fg("success", "●");
		case "failed":
			return theme.fg("error", "●");
	}
}
