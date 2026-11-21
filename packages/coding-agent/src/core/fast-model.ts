/**
 * The model for side requests that run next to the conversation, such as `web_fetch` reading a page:
 * the `fastModel` setting when it names a known model, otherwise the session's model.
 */

import type { Api, Model } from "@diffra-ai/ai";
import type { ModelRegistry } from "./model-registry.ts";
import { findExactModelReferenceMatch } from "./model-resolver.ts";
import type { Settings } from "./settings-schema.ts";

/** Resolve the side-request model; `undefined` when neither `fastModel` nor the session has one. */
export function resolveFastModel(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model<Api> | undefined,
): Model<Api> | undefined {
	const reference = settings.fastModel?.trim();
	if (!reference) return sessionModel;
	return findExactModelReferenceMatch(reference, registry.getAll()) ?? sessionModel;
}
