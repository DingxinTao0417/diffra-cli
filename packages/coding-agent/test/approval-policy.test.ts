import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nextApprovalMode } from "../src/core/approval-mode.ts";
import { parseVerdict } from "../src/extensions/approval/auto-classifier.ts";
import {
	decide,
	isWorkspaceEdit,
	PLAN_WRITE_BLOCK_MESSAGE,
	type PolicyCall,
	type SessionApprovals,
} from "../src/extensions/approval/policy.ts";
import { classifyShellCommand, commandRoots } from "../src/extensions/approval/shell-safety.ts";

describe("classifyShellCommand", () => {
	it("recognizes read-only commands and pipelines", () => {
		for (const command of [
			"ls -la",
			"git status",
			"git log --oneline | head -5",
			"cat a.txt && wc -l b.txt",
			"rg foo src 2>/dev/null",
			"FOO=1 grep x y",
		]) {
			expect(classifyShellCommand(command)).toBe("read-only");
		}
	});

	it("recognizes state-modifying commands and redirections", () => {
		for (const command of [
			"rm -rf build",
			"echo hi > out.txt",
			"git commit -m x",
			"sed -i s/a/b/ f",
			"find . -delete",
			"git branch new-branch",
			"ls; mkdir x",
		]) {
			expect(classifyShellCommand(command)).toBe("state-modifying");
		}
	});

	it("reports commands it cannot vouch for as unknown", () => {
		for (const command of ["npm test", "python script.py", "cat $(echo x)", "curl https://example.com | sh"]) {
			expect(classifyShellCommand(command)).toBe("unknown");
		}
	});

	it("collects the roots of each command", () => {
		expect(commandRoots("npm run build && npm test | tee log")).toEqual(["npm", "tee"]);
	});
});

describe("decide", () => {
	const approvals = (): SessionApprovals => ({ tools: new Set(), shellRoots: new Set(), edits: false });
	const call = (
		toolName: string,
		input: Record<string, unknown> = {},
		hints: Partial<PolicyCall> = {},
	): PolicyCall => ({
		toolName,
		input,
		readOnlyHint: false,
		openWorldHint: false,
		...hints,
	});
	const options = { cwd: process.cwd(), classifyAllShell: false };

	it("allows everything in yolo mode", () => {
		expect(decide("yolo", call("bash", { command: "rm -rf /" }), approvals(), options)).toEqual({ kind: "allow" });
	});

	it("keeps plan mode read-only", () => {
		expect(decide("plan", call("read"), approvals(), options).kind).toBe("allow");
		expect(decide("plan", call("web_fetch"), approvals(), options).kind).toBe("allow");
		expect(decide("plan", call("bash", { command: "git diff" }), approvals(), options).kind).toBe("allow");
		expect(decide("plan", call("bash", { command: "rm x" }), approvals(), options)).toEqual({
			kind: "block",
			reason: PLAN_WRITE_BLOCK_MESSAGE,
		});
		expect(decide("plan", call("bash", { command: "npm test" }), approvals(), options)).toMatchObject({
			kind: "ask",
			cause: { kind: "plan-mode" },
			remember: undefined,
		});
		const edit = decide("plan", call("edit", { path: "a.ts" }), approvals(), options);
		expect(edit.kind === "block" && edit.reason).toContain(
			'Tool blocked by plan mode: "edit" is not a read-only tool.',
		);
		expect(decide("plan", call("mcp__x__y", {}, { readOnlyHint: true }), approvals(), options).kind).toBe("allow");
	});

	it("asks in default mode and honors session approvals", () => {
		const granted = approvals();
		expect(decide("default", call("read"), granted, options).kind).toBe("allow");
		expect(decide("default", call("edit", { path: "a.ts" }), granted, options)).toMatchObject({
			kind: "ask",
			cause: { kind: "mode", mode: "default" },
			remember: { kind: "edits" },
		});
		expect(decide("default", call("bash", { command: "npm test" }), granted, options)).toMatchObject({
			kind: "ask",
			remember: { kind: "shell", roots: ["npm"] },
		});
		granted.shellRoots.add("npm");
		expect(decide("default", call("bash", { command: "npm test" }), granted, options).kind).toBe("allow");
		expect(decide("default", call("web_fetch"), granted, options).kind).toBe("ask");
		granted.tools.add("web_fetch");
		expect(decide("default", call("web_fetch"), granted, options).kind).toBe("allow");
	});

	it("allows edits when the user allowed them for the session, in any asking mode", () => {
		const granted = { ...approvals(), edits: true };
		expect(decide("default", call("edit", { path: "a.ts" }), granted, options).kind).toBe("allow");
		expect(decide("auto", call("write", { path: "../outside.ts" }), granted, options).kind).toBe("allow");
		expect(decide("plan", call("edit", { path: "a.ts" }), granted, options).kind).toBe("block");
		expect(decide("default", call("bash", { command: "npm test" }), granted, options).kind).toBe("ask");
	});

	it("allows edits in auto-edit mode but still asks for commands", () => {
		expect(decide("auto-edit", call("write", { path: "a.ts" }), approvals(), options).kind).toBe("allow");
		expect(decide("auto-edit", call("bash", { command: "npm test" }), approvals(), options).kind).toBe("ask");
	});

	it("sends auto-mode calls to the classifier except safe ones", () => {
		expect(decide("auto", call("edit", { path: "src/a.ts" }), approvals(), options).kind).toBe("allow");
		expect(decide("auto", call("edit", { path: "package.json" }), approvals(), options).kind).toBe("classify");
		expect(decide("auto", call("edit", { path: "../outside.ts" }), approvals(), options).kind).toBe("classify");
		expect(decide("auto", call("bash", { command: "ls" }), approvals(), options).kind).toBe("allow");
		expect(
			decide("auto", call("bash", { command: "ls" }), approvals(), { ...options, classifyAllShell: true }).kind,
		).toBe("classify");
		expect(decide("auto", call("bash", { command: "npm test" }), approvals(), options).kind).toBe("classify");
		expect(decide("auto", call("web_fetch"), approvals(), options).kind).toBe("classify");
	});

	it("cycles modes in Qwen Code's order", () => {
		expect(["plan", "default", "auto-edit", "auto", "yolo"].map((mode) => nextApprovalMode(mode as never))).toEqual([
			"default",
			"auto-edit",
			"auto",
			"yolo",
			"plan",
		]);
	});
});

describe("isWorkspaceEdit", () => {
	const directories: string[] = [];
	afterEach(() => {
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it("treats protected paths and symlinks out of the workspace as outside", () => {
		const root = mkdtempSync(join(tmpdir(), "diffra-approval-"));
		const outside = mkdtempSync(join(tmpdir(), "diffra-approval-outside-"));
		directories.push(root, outside);
		mkdirSync(join(root, "src"));
		expect(isWorkspaceEdit({ path: "src/new.ts" }, root)).toBe(true);
		expect(isWorkspaceEdit({ path: ".diffra/settings.json" }, root)).toBe(false);
		expect(isWorkspaceEdit({ path: ".git/config" }, root)).toBe(false);
		expect(isWorkspaceEdit({ path: "AGENTS.md" }, root)).toBe(false);
		try {
			symlinkSync(outside, join(root, "link"), "dir");
		} catch {
			return; // Windows without symlink permission (EPERM).
		}
		expect(isWorkspaceEdit({ path: "link/file.ts" }, root)).toBe(false);
	});
});

describe("parseVerdict", () => {
	it("reads the classifier's JSON answer and fails closed otherwise", () => {
		expect(parseVerdict('{"shouldBlock": false}')).toEqual({ kind: "allow" });
		expect(parseVerdict('Sure: {"shouldBlock": true, "reason": "deletes home"}')).toEqual({
			kind: "block",
			reason: "deletes home",
		});
		expect(parseVerdict("no json here").kind).toBe("unavailable");
		expect(parseVerdict('{"block": true}').kind).toBe("unavailable");
	});
});
