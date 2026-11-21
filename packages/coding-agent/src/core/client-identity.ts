import { type ClientIdentity, DIFFRA_ATTRIBUTION } from "@diffra-ai/ai";
import { VERSION } from "../config.ts";
import type { SettingsManager } from "./settings-manager.ts";
import { isInstallTelemetryEnabled } from "./telemetry.ts";

/**
 * How diffra's requests identify it to providers: a detailed `User-Agent` with diffra's version, and attribution to diffra as a
 * CLI agent while install telemetry is enabled.
 */
export function getClientIdentity(settingsManager: SettingsManager): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: isInstallTelemetryEnabled(settingsManager) ? DIFFRA_ATTRIBUTION : null,
	};
}
