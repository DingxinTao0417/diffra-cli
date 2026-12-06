import { describe, expect, it } from "vitest";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";

const model = { provider: "provider", id: "family/model" };
const modelKey = "provider/family/model";
const defaults = { enabled: true, thresholdPercent: 80, keepRecentTokens: 20000 };

// Regression coverage for #8133.
describe("compaction model overrides", () => {
	it("uses defaults without compaction settings", () => {
		const manager = SettingsManager.inMemory();
		expect(manager.getCompactionSettings()).toEqual(defaults);
		expect(manager.getCompactionSettings(model)).toEqual(defaults);
	});

	it("resolves each field independently and keeps individual getters consistent", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				thresholdPercent: 70,
				keepRecentTokens: 10000,
				modelOverrides: { [modelKey]: { thresholdPercent: 60 } },
			},
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			thresholdPercent: 60,
			keepRecentTokens: 10000,
		});
		expect(manager.getCompactionThresholdPercent(model)).toBe(60);
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(10000);
		expect(manager.getCompactionSettings()).toEqual({ enabled: true, thresholdPercent: 70, keepRecentTokens: 10000 });

		manager.applyOverrides({ compaction: { modelOverrides: { [modelKey]: { keepRecentTokens: 30000 } } } });
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(30000);
		expect(manager.getCompactionThresholdPercent(model)).toBe(60);
	});

	it("falls back to built-in defaults for missing fields", () => {
		const manager = SettingsManager.inMemory({
			compaction: { modelOverrides: { [modelKey]: { keepRecentTokens: 1024 } } },
		});
		expect(manager.getCompactionSettings(model)).toEqual({ ...defaults, keepRecentTokens: 1024 });
	});

	it("matches exact provider/model IDs, including IDs containing slashes", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				modelOverrides: {
					[modelKey]: { thresholdPercent: 60 },
					"provider/*": { thresholdPercent: 1 },
					"family/model": { thresholdPercent: 2 },
				},
			},
		});
		expect(manager.getCompactionThresholdPercent(model)).toBe(60);
		for (const other of [
			{ provider: "other", id: model.id },
			{ provider: model.provider, id: "other" },
			{ provider: model.provider, id: "family/Model" },
		]) {
			expect(manager.getCompactionSettings(other)).toEqual(defaults);
		}
	});

	it("merges project model overrides per field before resolving fallbacks", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({
				compaction: {
					thresholdPercent: 70,
					modelOverrides: {
						[modelKey]: { thresholdPercent: 60, keepRecentTokens: 30000 },
						"provider/other": { keepRecentTokens: 4096 },
					},
				},
			}),
		);
		storage.withLock("project", () =>
			JSON.stringify({
				compaction: { thresholdPercent: 90, modelOverrides: { [modelKey]: { keepRecentTokens: 2000 } } },
			}),
		);
		const manager = SettingsManager.fromStorage(storage);
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			thresholdPercent: 60,
			keepRecentTokens: 2000,
		});
		expect(manager.getCompactionSettings({ provider: "provider", id: "other" })).toEqual({
			enabled: true,
			thresholdPercent: 90,
			keepRecentTokens: 4096,
		});
		await manager.reload();
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(2000);
		manager.setProjectTrusted(false);
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(30000);
	});

	it("keeps enabled global and preserves overrides when saving the toggle", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({
				compaction: { modelOverrides: { [modelKey]: { enabled: false, thresholdPercent: 60 } } },
			}),
		);
		const manager = SettingsManager.fromStorage(storage);
		expect(manager.getCompactionSettings(model).enabled).toBe(true);
		manager.setCompactionEnabled(false);
		await manager.flush();
		await manager.reload();
		expect(manager.getCompactionSettings(model)).toEqual({ ...defaults, enabled: false, thresholdPercent: 60 });
	});

	it("saves the ordinary threshold percent and keeps model overrides", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({ compaction: { modelOverrides: { [modelKey]: { thresholdPercent: 60 } } } }),
		);
		const manager = SettingsManager.fromStorage(storage);
		manager.setCompactionThresholdPercent(70);
		await manager.flush();
		await manager.reload();
		expect(manager.getCompactionThresholdPercent()).toBe(70);
		expect(manager.getCompactionThresholdPercent(model)).toBe(60);
		for (const value of [0, 101, 1.5, Number.NaN]) {
			expect(() => manager.setCompactionThresholdPercent(value)).toThrow("Expected an integer from 1 to 100.");
		}
		expect(manager.getCompactionThresholdPercent()).toBe(70);
	});

	// Each field with values its validator rejects, a valid value for the other layer, and the error tail.
	const fieldCases = [
		{
			field: "thresholdPercent",
			invalid: [null, 0, 101, -1, 1.5, "80", true, {}, []],
			valid: 50,
			expected: "Expected an integer from 1 to 100.",
		},
		{
			field: "keepRecentTokens",
			invalid: [null, -1, 1.5, "400000", true, {}, [], Number.MAX_SAFE_INTEGER + 1],
			valid: 4096,
			expected: "Expected a non-negative safe integer.",
		},
	] as const;

	describe.each(fieldCases)("model override $field", ({ field, invalid, expected }) => {
		it.each(invalid)("reports invalid values: %j", (value) => {
			const storage = new InMemorySettingsStorage();
			storage.withLock("global", () =>
				JSON.stringify({
					compaction: { modelOverrides: { [modelKey]: { [field]: value } } },
				}),
			);
			const manager = SettingsManager.fromStorage(storage);
			expect(() => manager.getCompactionSettings(model)).toThrow(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(value)}. ${expected}`,
			);
			expect(manager.getCompactionSettings()).toEqual(defaults);
			expect(manager.getCompactionSettings({ provider: "other", id: model.id })).toEqual(defaults);
		});

		it.each([Number.NaN, Infinity, -Infinity])("reports non-finite runtime values: %s", (value) => {
			const manager = SettingsManager.inMemory();
			manager.applyOverrides({ compaction: { modelOverrides: { [modelKey]: { [field]: value } } } });
			expect(() => manager.getCompactionSettings(model)).toThrow(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(value)}`,
			);
		});
	});

	describe.each(fieldCases)("ordinary compaction.$field", ({ field, invalid, valid, expected }) => {
		it.each(invalid)("reports invalid values even when a valid model override exists: %j", (value) => {
			const storage = new InMemorySettingsStorage();
			storage.withLock("global", () =>
				JSON.stringify({
					compaction: {
						[field]: value,
						modelOverrides: { [modelKey]: { [field]: valid } },
					},
				}),
			);
			const manager = SettingsManager.fromStorage(storage);
			const error = `Invalid compaction.${field} setting: ${String(value)}. ${expected}`;
			expect(() => manager.getCompactionSettings()).toThrow(error);
			expect(() => manager.getCompactionSettings(model)).toThrow(error);
		});

		it.each([Number.NaN, Infinity, -Infinity])("reports non-finite runtime values: %s", (value) => {
			const manager = SettingsManager.inMemory();
			manager.applyOverrides({ compaction: { [field]: value } });
			expect(() => manager.getCompactionSettings()).toThrow(`Invalid compaction.${field} setting: ${String(value)}`);
		});
	});

	it.each([null, false, 42, "invalid", []])("reports malformed model entries: %j", (entry) => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ compaction: { modelOverrides: { [modelKey]: entry } } }));
		expect(() => SettingsManager.fromStorage(storage).getCompactionSettings(model)).toThrow(
			`Invalid compaction.modelOverrides["${modelKey}"] setting: ${String(entry)}. Expected an object.`,
		);
	});

	it("accepts the boundary values in ordinary settings and model overrides", () => {
		const manager = SettingsManager.inMemory({
			compaction: { thresholdPercent: 1, keepRecentTokens: 0 },
		});
		expect(manager.getCompactionSettings(model)).toEqual({ enabled: true, thresholdPercent: 1, keepRecentTokens: 0 });
		manager.applyOverrides({
			compaction: {
				thresholdPercent: 50,
				keepRecentTokens: 1000,
				modelOverrides: { [modelKey]: { thresholdPercent: 100, keepRecentTokens: 0 } },
			},
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			thresholdPercent: 100,
			keepRecentTokens: 0,
		});
		manager.applyOverrides({ compaction: { modelOverrides: { [modelKey]: { thresholdPercent: 1 } } } });
		expect(manager.getCompactionThresholdPercent(model)).toBe(1);
		manager.applyOverrides({ compaction: { thresholdPercent: 100 } });
		expect(manager.getCompactionThresholdPercent()).toBe(100);
	});
});
