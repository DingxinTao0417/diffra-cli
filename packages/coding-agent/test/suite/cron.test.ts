import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type TranscriptContext,
} from "@diffra-ai/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createCronExtension } from "../../src/extensions/cron/index.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";

type Step = AssistantMessage | ((context: TranscriptContext) => AssistantMessage);

describe("scheduled tasks", () => {
	const harnesses: Harness[] = [];
	beforeEach(() => {
		initTheme("dark");
		// Only the scheduler's clock and ticker are fake; the agent's own timers stay real.
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date(2026, 0, 5, 10, 7, 0) });
	});
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	async function setup(settings: Partial<Settings> = {}) {
		const steps: Step[] = [];
		const requests: TranscriptContext[] = [];
		const harness = await createHarness({ settings, extensionFactories: [createCronExtension()] });
		harnesses.push(harness);
		const notices: Array<{ message: string; type?: string }> = [];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify: (message, type) => notices.push({ message, type }) }),
		});
		harness.setResponses(
			Array.from({ length: 30 }, () => (context: TranscriptContext) => {
				requests.push(context);
				const step = steps.shift() ?? fauxAssistantMessage("ok");
				return typeof step === "function" ? step(context) : step;
			}),
		);
		return { harness, steps, requests, notices };
	}

	const lastInput = (context: TranscriptContext) => JSON.stringify(context.messages.at(-1));
	/** Move the clock on and let the ticker deliver what is due. */
	const advance = async (harness: Harness, ms: number) => {
		vi.advanceTimersByTime(ms);
		await vi.waitFor(() => expect(harness.session.isStreaming).toBe(false));
	};

	it("/loop with an interval schedules a job, runs the prompt now, and again at each slot", async () => {
		const t = await setup();
		await t.harness.session.prompt("/loop 5m check the build");
		expect(t.notices[0].message).toMatch(
			/^Scheduled [a-z0-9]{8}: "check the build" every 5 minutes \(\*\/5 \* \* \* \*\)\./,
		);
		expect(t.notices[0].message).toContain("Session-only; expires after 7 days. Cancel it with /loop clear.");
		await vi.waitFor(() => expect(t.requests).toHaveLength(1));
		expect(lastInput(t.requests[0])).toContain("check the build");

		await advance(t.harness, 2 * 60_000);
		expect(t.requests).toHaveLength(1);
		await advance(t.harness, 2 * 60_000);
		await vi.waitFor(() => expect(t.requests).toHaveLength(2));
		expect(lastInput(t.requests[1])).toContain("check the build");

		await t.harness.session.prompt("/loop list");
		expect(t.notices.at(-1)?.message).toMatch(
			/ — \*\/5 \* \* \* \* \(recurring\) \[session-only\]: check the build$/,
		);
		await t.harness.session.prompt("/loop clear");
		expect(t.notices.at(-1)?.message).toBe("Cancelled 1 job.");
		await t.harness.session.prompt("/loop list");
		expect(t.notices.at(-1)?.message).toBe("No active cron jobs or loop wakeups.");
	});

	it("cron_create schedules a one-shot that fires once while idle", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([
				fauxToolCall("cron_create", { cron: "15 10 5 1 *", prompt: "remind me to stretch", recurring: false }),
			]),
			fauxAssistantMessage("Scheduled."),
		);
		await t.harness.session.prompt("remind me at 10:15 to stretch");
		expect(lastInput(t.requests[1])).toMatch(/Scheduled one-shot task [a-z0-9]{8} \(15 10 5 1 \*\)\./);
		expect(getCurrentTools(t.requests[0].messages).map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["cron_create", "cron_list", "cron_delete", "loop_wakeup"]),
		);
		await advance(t.harness, 9 * 60_000);
		await vi.waitFor(() => expect(t.requests).toHaveLength(3));
		expect(lastInput(t.requests[2])).toContain("remind me to stretch");
		await advance(t.harness, 60 * 60_000);
		expect(t.requests).toHaveLength(3);
	});

	it("refuses durable jobs and invalid expressions", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([
				fauxToolCall("cron_create", { cron: "*/5 * * * *", prompt: "x", durable: true }),
				fauxToolCall("cron_create", { cron: "* * *", prompt: "x" }),
				fauxToolCall("cron_delete", { id: "nope1234" }),
			]),
			fauxAssistantMessage("done"),
		);
		await t.harness.session.prompt("schedule");
		const results = JSON.stringify(t.requests[1].messages.slice(-3));
		expect(results).toContain("Error creating cron job: Durable cron jobs are not supported in standalone sessions.");
		expect(results).toContain(
			'Error creating cron job: Cron expression must have exactly 5 fields, got 3: \\"* * *\\"',
		);
		expect(results).toContain("Job nope1234 not found.");
	});

	it("a self-paced /loop gives the protocol and re-runs /loop when its wakeup fires", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([
				fauxToolCall("loop_wakeup", {
					delaySeconds: 120,
					prompt: "/loop check the deploy",
					reason: "deploy running",
				}),
			]),
			fauxAssistantMessage("Checked; next check in 2 minutes."),
			fauxAssistantMessage("Deploy finished."),
		);
		await t.harness.session.prompt("/loop check the deploy");
		await vi.waitFor(() => expect(t.requests).toHaveLength(2));
		expect(lastInput(t.requests[0])).toContain("# /loop: self-paced loop");
		expect(lastInput(t.requests[0])).toContain("check the deploy");
		expect(lastInput(t.requests[1])).toContain("Scheduled for:");
		await t.harness.session.prompt("/loop list");
		expect(t.notices.at(-1)?.message).toContain("(one-shot) [session-only]: /loop check the deploy");

		await advance(t.harness, 121_000);
		await vi.waitFor(() => expect(t.requests).toHaveLength(3));
		expect(lastInput(t.requests[2])).toContain("# /loop: self-paced loop");
		await t.harness.session.prompt("/loop list");
		expect(t.notices.at(-1)?.message).toBe("No active cron jobs or loop wakeups.");
	});

	it("a bare /loop runs an autonomous loop: guidance first, short ticks after", async () => {
		const t = await setup();
		t.steps.push(
			fauxAssistantMessage([
				fauxToolCall("loop_wakeup", { delaySeconds: 600, prompt: "<<autonomous-loop-dynamic>>" }),
			]),
			fauxAssistantMessage("Nothing to do."),
		);
		await t.harness.session.prompt("/loop");
		await vi.waitFor(() => expect(t.requests).toHaveLength(2));
		expect(t.notices.at(-1)?.message).toBe("Running an autonomous loop on your work at the model's pace.");
		expect(lastInput(t.requests[0])).toContain("# Autonomous loop\\n");
		await advance(t.harness, 601_000);
		await vi.waitFor(() => expect(t.requests).toHaveLength(3));
		expect(lastInput(t.requests[2])).toContain("# Autonomous loop tick (self-paced)");
		expect(lastInput(t.requests[2])).not.toContain("# Autonomous loop\\n");
	});

	it("is off with experimental.cron false", async () => {
		const t = await setup({ experimental: { cron: false } });
		await t.harness.session.prompt("/loop 5m check");
		expect(t.notices.at(-1)).toEqual({
			message: "Scheduled tasks are off: the experimental.cron setting is false or DIFFRA_DISABLE_CRON is set.",
			type: "error",
		});
		expect(t.harness.session.getActiveToolNames()).not.toContain("cron_create");
	});
});
