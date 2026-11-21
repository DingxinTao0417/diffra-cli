import { describe, expect, it } from "vitest";
import {
	type BackgroundAgent,
	BackgroundAgents,
	formatNotification,
	settle,
} from "../src/extensions/agents/background.ts";

describe("BackgroundAgents", () => {
	it("queues agents beyond the limit and starts them as slots free", async () => {
		const releases: Array<() => void> = [];
		const agents = new BackgroundAgents({ getLimit: () => 1, onChange: () => {} });
		const run = (agent: BackgroundAgent) =>
			new Promise<void>((resolve) => {
				releases.push(() => {
					settle(agent, { kind: "goal", text: "ok" });
					agents.update(agent);
					resolve();
				});
			});
		const first = agents.launch({ agentType: "a", description: "first", toolCallId: "c1" }, run);
		const second = agents.launch({ agentType: "a", description: "second", toolCallId: "c2" }, run);
		expect([first.status, second.status]).toEqual(["running", "queued"]);
		releases[0]();
		await Promise.resolve();
		expect([first.status, second.status]).toEqual(["completed", "running"]);
	});

	it("cancels queued agents at once and running ones through their signal", () => {
		const agents = new BackgroundAgents({ getLimit: () => 1, onChange: () => {} });
		const running = agents.launch(
			{ agentType: "a", description: "r", toolCallId: "c1" },
			() => new Promise(() => {}),
		);
		const queued = agents.launch({ agentType: "a", description: "q", toolCallId: "c2" }, () => new Promise(() => {}));
		expect(agents.stop(queued.id)).toBe(true);
		expect(queued.status).toBe("cancelled");
		expect(agents.stop(running.id)).toBe(true);
		expect(running.controller.signal.aborted).toBe(true);
		expect(agents.stop("missing")).toBe(false);
	});
});

describe("formatNotification", () => {
	it("escapes XML and reports failures as errors", () => {
		const agents = new BackgroundAgents({ getLimit: () => 1, onChange: () => {} });
		const agent = agents.launch(
			{ agentType: "explore", description: "find <x> & y", toolCallId: "call_1" },
			() => new Promise(() => {}),
		);
		settle(agent, { kind: "error", message: "boom", partial: "" });
		const text = formatNotification(agent, 0);
		expect(text).toContain(`<task-id>${agent.id}</task-id>`);
		expect(text).toContain("<status>failed</status>");
		expect(text).toContain('<summary>Agent "find &lt;x&gt; &amp; y" failed.</summary>');
		expect(text).toContain("<result>Error: Subagent did not complete (terminate mode: ERROR). boom</result>");
		expect(text).toContain("<all-terminal>true</all-terminal>");
	});
});
