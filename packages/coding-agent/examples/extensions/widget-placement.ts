import type { ExtensionAPI } from "@diffra-ai/cli";

export default function widgetPlacementExtension(diffra: ExtensionAPI) {
	diffra.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget("widget-above", ["Above editor widget"]);
		ctx.ui.setWidget("widget-below", ["Below editor widget"], { placement: "belowEditor" });
	});
}
