import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@diffra-ai/ai";
import type { ToolResultMessage } from "@diffra-ai/ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalRequest } from "../../src/core/decisions.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

// The session's own write tool under a read-only sandbox: no shell, so this runs the same on every platform.
describe("sandbox escalation in a session", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(
		settings: Partial<Settings>,
		select: ExtensionUIContext["select"],
		ui: Partial<ExtensionUIContext> = {},
	) {
		const harness = await createHarness({ settings: { sandbox: { mode: "read-only" }, ...settings } });
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext({ select, ...ui }) });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: "hello" })]),
			fauxAssistantMessage("done"),
		]);
		return harness;
	}

	function writeResult(harness: Harness): ToolResultMessage {
		const result = harness.session.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		if (!result) throw new Error("no tool result");
		return result;
	}

	it("asks in auto-edit mode and writes once the user allows it", async () => {
		const titles: string[] = [];
		const harness = await setup({ approvalMode: "auto-edit" }, async (title, options) => {
			titles.push(title);
			return options[0];
		});
		await harness.session.prompt("write notes");
		expect(titles).toHaveLength(1);
		expect(titles[0]).toContain("The sandbox blocked writing");
		expect(writeResult(harness).isError).toBe(false);
		expect(readFileSync(join(harness.tempDir, "notes.txt"), "utf-8")).toBe("hello");
	});

	it("keeps the denial when the user declines", async () => {
		const harness = await setup({ approvalMode: "default" }, async () => "No");
		await harness.session.prompt("write notes");
		expect(writeResult(harness).isError).toBe(true);
		expect(existsSync(join(harness.tempDir, "notes.txt"))).toBe(false);
	});

	it("asks hosts that render approvals with the denied action", async () => {
		const requests: ApprovalRequest[] = [];
		const harness = await setup({ approvalMode: "default" }, async () => undefined, {
			approve: async (request) => {
				requests.push(request);
				return { kind: "once" };
			},
		});
		await harness.session.prompt("write notes");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ kind: "sandbox", action: { kind: "write" } });
		expect(requests[0].title).toContain("The sandbox blocked writing");
		expect(readFileSync(join(harness.tempDir, "notes.txt"), "utf-8")).toBe("hello");
	});

	it("never asks in yolo mode", async () => {
		let asked = false;
		const harness = await setup({ approvalMode: "yolo" }, async () => {
			asked = true;
			return undefined;
		});
		await harness.session.prompt("write notes");
		expect(asked).toBe(false);
		expect(writeResult(harness).isError).toBe(true);
	});
});
