import { afterEach, describe, expect, it } from "vitest";
import { areExperimentalFeaturesEnabled } from "../src/core/experimental.ts";

describe("areExperimentalFeaturesEnabled", () => {
	const originalDiffraExperimental = process.env.DIFFRA_EXPERIMENTAL;

	afterEach(() => {
		if (originalDiffraExperimental === undefined) {
			delete process.env.DIFFRA_EXPERIMENTAL;
		} else {
			process.env.DIFFRA_EXPERIMENTAL = originalDiffraExperimental;
		}
	});

	it("returns false when DIFFRA_EXPERIMENTAL is unset", () => {
		delete process.env.DIFFRA_EXPERIMENTAL;

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when DIFFRA_EXPERIMENTAL is empty", () => {
		process.env.DIFFRA_EXPERIMENTAL = "";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns true when DIFFRA_EXPERIMENTAL is set to 1", () => {
		process.env.DIFFRA_EXPERIMENTAL = "1";

		expect(areExperimentalFeaturesEnabled()).toBe(true);
	});

	it("returns false when DIFFRA_EXPERIMENTAL is set to 0", () => {
		process.env.DIFFRA_EXPERIMENTAL = "0";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when DIFFRA_EXPERIMENTAL is set to a non-1 value", () => {
		process.env.DIFFRA_EXPERIMENTAL = "true";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});
});
