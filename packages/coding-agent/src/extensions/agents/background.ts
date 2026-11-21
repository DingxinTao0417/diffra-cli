/**
 * Background subagents: runs the `agent` tool started without waiting for them. At most a set number
 * run at once and the rest wait in order; each ends with a `<task-notification>` for the parent agent.
 */

import { randomBytes } from "node:crypto";
import type { SubagentOutcome, SubagentProgress } from "./runner.ts";

export type BackgroundStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/** One background subagent and its live state. */
export interface BackgroundAgent {
	id: string;
	agentType: string;
	description: string;
	/** The `agent` call that started it. */
	toolCallId: string;
	status: BackgroundStatus;
	queuedAt: number;
	startedAt?: number;
	endedAt?: number;
	progress?: SubagentProgress;
	/** The final text, or the partial text and reason for an incomplete run. */
	result?: string;
	outputFile?: string;
	controller: AbortController;
}

/** Background agents of one session, with a cap on how many run at once. */
export class BackgroundAgents {
	private readonly agents = new Map<string, BackgroundAgent>();
	private readonly waiting: Array<{ agent: BackgroundAgent; run: () => Promise<void> }> = [];
	private readonly getLimit: () => number;
	private readonly onChange: () => void;

	constructor(options: { getLimit(): number; onChange(): void }) {
		this.getLimit = options.getLimit;
		this.onChange = options.onChange;
	}

	/** Register an agent and run it now, or once a slot frees. `run` must settle its status. */
	launch(
		fields: Pick<BackgroundAgent, "agentType" | "description" | "toolCallId">,
		run: (agent: BackgroundAgent) => Promise<void>,
	): BackgroundAgent {
		const agent: BackgroundAgent = {
			...fields,
			id: `${fields.agentType}-${randomBytes(4).toString("hex")}`,
			status: "queued",
			queuedAt: Date.now(),
			controller: new AbortController(),
		};
		this.agents.set(agent.id, agent);
		this.waiting.push({ agent, run: () => run(agent) });
		this.startWaiting();
		return agent;
	}

	get(id: string): BackgroundAgent | undefined {
		return this.agents.get(id);
	}

	list(): BackgroundAgent[] {
		return [...this.agents.values()];
	}

	/** Agents that have not finished yet. */
	active(): BackgroundAgent[] {
		return this.list().filter((agent) => agent.status === "queued" || agent.status === "running");
	}

	/** Cancel a queued or running agent. Returns false when it already finished. */
	stop(id: string): boolean {
		const agent = this.agents.get(id);
		if (!agent || (agent.status !== "queued" && agent.status !== "running")) return false;
		agent.controller.abort();
		const index = this.waiting.findIndex((entry) => entry.agent === agent);
		if (index !== -1) {
			this.waiting.splice(index, 1);
			agent.status = "cancelled";
			agent.endedAt = Date.now();
			this.onChange();
		}
		return true;
	}

	/** Cancel every agent and forget them, for example when the session changes. */
	stopAll(): void {
		for (const agent of this.active()) agent.controller.abort();
		this.waiting.length = 0;
		this.agents.clear();
		this.onChange();
	}

	/** Record progress of a running agent. */
	update(agent: BackgroundAgent): void {
		this.onChange();
		if (agent.status !== "queued" && agent.status !== "running") this.startWaiting();
	}

	private startWaiting(): void {
		while (
			this.waiting.length > 0 &&
			this.list().filter((agent) => agent.status === "running").length < this.getLimit()
		) {
			const next = this.waiting.shift();
			if (!next) break;
			next.agent.status = "running";
			next.agent.startedAt = Date.now();
			const agent = next.agent;
			next.run().catch((error: unknown) => {
				agent.status = "failed";
				agent.result = error instanceof Error ? error.message : String(error);
				agent.endedAt = Date.now();
				this.onChange();
			});
		}
		this.onChange();
	}
}

/** The status and result text of a finished run. */
export function settle(agent: BackgroundAgent, outcome: SubagentOutcome): void {
	agent.endedAt = Date.now();
	if (outcome.kind === "goal") {
		agent.status = "completed";
		agent.result = outcome.text;
	} else if (outcome.kind === "cancelled") {
		agent.status = "cancelled";
		agent.result = outcome.partial;
	} else {
		agent.status = outcome.kind === "error" ? "failed" : "completed";
		agent.result = incompleteResult(outcome);
	}
}

/** The model-facing text of an incomplete run: the reason, then what the agent produced. */
export function incompleteResult(outcome: Exclude<SubagentOutcome, { kind: "goal" }>): string {
	switch (outcome.kind) {
		case "error":
			return `Subagent did not complete (terminate mode: ERROR). ${outcome.message}${outcome.partial ? `\nOutput captured before the failure follows:\n${outcome.partial}` : ""}`;
		case "cancelled":
			return `Agent was cancelled by the user.${outcome.partial ? `\nPartial result follows:\n${outcome.partial}` : ""}`;
		case "timeout":
			return `Subagent did not complete (terminate mode: TIMEOUT). It ran out of time, so re-running the same call will time out again; raise the agent's \`runConfig.max_time_minutes\` instead.${outcome.partial ? `\n${outcome.partial}` : ""}`;
		case "max-turns":
			return `Subagent did not complete (terminate mode: MAX_TURNS). It ran out of turns, so re-running the same call will stop at the same point; raise the agent's \`maxTurns\` (or \`runConfig.max_turns\`) instead.${outcome.partial ? `\n${outcome.partial}` : ""}`;
	}
}

/** The `<task-notification>` message the parent agent receives when a background agent finishes. */
export function formatNotification(agent: BackgroundAgent, remaining: number): string {
	const summary =
		agent.status === "cancelled"
			? `Agent "${agent.description}" was cancelled.`
			: `Agent "${agent.description}" ${agent.status === "failed" ? "failed" : "completed"}.`;
	const progress = agent.progress;
	const duration = (agent.endedAt ?? Date.now()) - (agent.startedAt ?? agent.queuedAt);
	const lines = [
		"<task-notification>",
		`<task-id>${escapeXml(agent.id)}</task-id>`,
		`<tool-use-id>${escapeXml(agent.toolCallId)}</tool-use-id>`,
		`<status>${agent.status}</status>`,
		`<summary>${escapeXml(summary)}</summary>`,
		`<remaining>${remaining}</remaining>`,
		`<all-terminal>${remaining === 0}</all-terminal>`,
		`<result>${escapeXml(agent.status === "failed" ? `Error: ${agent.result ?? ""}` : (agent.result ?? ""))}</result>`,
		...(agent.outputFile ? [`<output-file>${escapeXml(agent.outputFile)}</output-file>`] : []),
		`<usage><total_tokens>${progress?.tokens ?? 0}</total_tokens><tool_uses>${progress?.toolUses ?? 0}</tool_uses><duration_ms>${duration}</duration_ms></usage>`,
		"</task-notification>",
	];
	return lines.join("\n");
}

function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
