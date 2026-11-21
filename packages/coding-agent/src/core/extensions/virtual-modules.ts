import * as bundledDiffraAgentCore from "@diffra-ai/agent-core";
import * as bundledDiffraAiModels from "@diffra-ai/ai/models";
import * as bundledDiffraAiOauth from "@diffra-ai/ai/oauth";
import * as bundledDiffraAiProviders from "@diffra-ai/ai/providers/all";
import * as bundledDiffraTui from "@diffra-ai/tui";
import * as bundledTypebox from "typebox";
import * as bundledTypeboxCompile from "typebox/compile";
import * as bundledTypeboxValue from "typebox/value";
// This import is safe because loader.ts exports are not re-exported from index.ts.
// Extensions can therefore import from @diffra-ai/cli.
import * as bundledDiffraCodingAgent from "../../index.ts";
import * as bundledDiffraAiExtensionView from "./diffra-ai-extension-view.ts";

/** Modules available to extensions in source and compiled binary runtimes. */
export const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: bundledTypebox,
	"typebox/compile": bundledTypeboxCompile,
	"typebox/value": bundledTypeboxValue,
	"@sinclair/typebox": bundledTypebox,
	"@sinclair/typebox/compile": bundledTypeboxCompile,
	"@sinclair/typebox/value": bundledTypeboxValue,
	"@diffra-ai/agent-core": bundledDiffraAgentCore,
	"@diffra-ai/tui": bundledDiffraTui,
	// Extensions resolve the diffra-ai root to the compat entrypoint (a strict
	// superset of the core entrypoint) plus TypeBox's Type, Static and TSchema:
	// existing extensions using the old global API and diffra-ai's former TypeBox
	// re-exports keep working.
	"@diffra-ai/ai": bundledDiffraAiExtensionView,
	"@diffra-ai/ai/compat": bundledDiffraAiExtensionView,
	"@diffra-ai/ai/models": bundledDiffraAiModels,
	"@diffra-ai/ai/oauth": bundledDiffraAiOauth,
	"@diffra-ai/ai/providers/all": bundledDiffraAiProviders,
	"@diffra-ai/cli": bundledDiffraCodingAgent,
};
