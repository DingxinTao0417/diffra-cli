/**
 * Subagent call scopes, announced on `diffra.events`: while a subagent runs, the tool calls it makes
 * have ids below its `agent` call's id. The approval extension applies the subagent's approval mode
 * to them, and denies calls that would need a dialog when the subagent runs in the background.
 */

import { type ApprovalMode, isApprovalMode } from "../../core/approval-mode.ts";

/** Channel on `diffra.events` for {@link SubagentScopeEvent}s. */
export const SUBAGENT_SCOPE_CHANNEL = "diffra:subagent-scope";

/** A subagent started (its calls have ids `<callId>/...`) or ended, with its final text. */
export type SubagentScopeEvent =
	| { kind: "start"; callId: string; agentType: string; background: boolean; approvalMode: ApprovalMode }
	| { kind: "end"; callId: string; agentType: string; lastMessage: string };

/** The scope of one running subagent. */
export interface SubagentScope {
	background: boolean;
	approvalMode: ApprovalMode;
}

/** Whether event bus data is a scope event (a trust boundary: any extension can emit on the channel). */
export function isSubagentScopeEvent(value: unknown): value is SubagentScopeEvent {
	if (typeof value !== "object" || value === null) return false;
	const event = value as Record<string, unknown>;
	if (typeof event.callId !== "string" || typeof event.agentType !== "string") return false;
	if (event.kind === "end") return typeof event.lastMessage === "string";
	return event.kind === "start" && typeof event.background === "boolean" && isApprovalMode(event.approvalMode);
}

/**
 * The scope a call belongs to: the innermost running subagent whose call id prefixes `toolCallId`.
 * A background ancestor makes the scope background too, since nobody can answer its dialogs.
 */
export function findScope(scopes: ReadonlyMap<string, SubagentScope>, toolCallId: string): SubagentScope | undefined {
	let innermost: { id: string; scope: SubagentScope } | undefined;
	let background = false;
	for (const [id, scope] of scopes) {
		if (!toolCallId.startsWith(`${id}/`)) continue;
		background ||= scope.background;
		if (!innermost || id.length > innermost.id.length) innermost = { id, scope };
	}
	return innermost ? { ...innermost.scope, background } : undefined;
}
