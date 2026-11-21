import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { aggregate } from "../src/extensions/hooks/aggregate.ts";
import { type HookConfig, parseHooksSetting } from "../src/extensions/hooks/config.ts";
import { matchesHook } from "../src/extensions/hooks/matcher.ts";
import { type HookOutput, type HookResult, runHook } from "../src/extensions/hooks/runner.ts";

describe("matchesHook", () => {
	const tool = (matcher: string | undefined, subject: string) => matchesHook(matcher, subject, { toolNames: true });
	it("matches everything for empty, *, and .*", () => {
		for (const matcher of [undefined, "", "*", ".*", "  "]) expect(tool(matcher, "bash")).toBe(true);
	});
	it("matches exact names, Claude Code aliases, lists, and regular expressions", () => {
		expect(tool("bash", "bash")).toBe(true);
		expect(tool("Bash", "bash")).toBe(true);
		expect(tool("Write|Edit", "edit")).toBe(true);
		expect(tool("Write|Edit", "bash")).toBe(false);
		expect(tool("^mcp__github__", "mcp__github__create_issue")).toBe(true);
		expect(tool("web_.*", "web_fetch")).toBe(true);
		expect(tool("(unclosed", "bash")).toBe(false);
		expect(matchesHook("Bash", "bash", { toolNames: false })).toBe(false);
	});
});

describe("parseHooksSetting", () => {
	it("reads groups, defaults, and legacy millisecond timeouts", () => {
		const { table, warnings } = parseHooksSetting({
			PreToolUse: [
				{
					matcher: "bash",
					sequential: true,
					hooks: [
						{ type: "command", command: "check.sh", timeout: 5 },
						{ type: "command", command: "old.sh", timeout: 5000 },
						{ type: "http", url: "https://hooks.example/x" },
						{ type: "command", command: "check.sh", timeout: 5 },
					],
				},
			],
		});
		expect(warnings).toEqual([]);
		const hooks = table.PreToolUse?.[0].hooks ?? [];
		expect(table.PreToolUse?.[0]).toMatchObject({ matcher: "bash", sequential: true });
		expect(hooks.map((hook) => hook.timeoutMs)).toEqual([5000, 5000, 600_000]);
	});

	it("warns about unknown and unsupported events and invalid hooks", () => {
		const { table, warnings } = parseHooksSetting({
			Nope: [],
			TodoCreated: [],
			Stop: [{ hooks: [{ type: "command" }, { type: "magic" }] }, { matcher: "x" }],
		});
		expect(table).toEqual({});
		expect(warnings).toEqual([
			"Invalid hook event name: Nope",
			'Hook event "TodoCreated" is not supported by diffra; its hooks are ignored.',
			"A Stop command hook without its command was skipped.",
			'A Stop hook with unknown type "magic" was skipped.',
			'A Stop hook group without a "hooks" array was skipped.',
		]);
	});
});

describe("aggregate", () => {
	const hook: HookConfig = { type: "command", command: "x", timeoutMs: 1000, async: false };
	const success = (output: HookOutput): HookResult => ({
		kind: "success",
		hook,
		output,
	});

	it("blocks when any hook blocks and joins reasons and context", () => {
		const verdict = aggregate("Stop", [
			success({ decision: "block", reason: "tests fail", hookSpecificOutput: { additionalContext: "<run tests>" } }),
			{ kind: "blocking", hook, output: { decision: "deny", reason: "lint fails" } },
			{ kind: "error", hook, message: "boom" },
		]);
		expect(verdict).toMatchObject({
			blocked: true,
			reason: "tests fail\nlint fails",
			additionalContext: "&lt;run tests&gt;",
		});
		expect(verdict.errors).toEqual(["x: boom"]);
	});

	it("takes the strictest permission and the last replacement input", () => {
		const verdict = aggregate("PreToolUse", [
			success({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "a" } } }),
			success({
				hookSpecificOutput: {
					permissionDecision: "ask",
					permissionDecisionReason: "check",
					updatedInput: { command: "b" },
				},
			}),
		]);
		expect(verdict).toMatchObject({
			permission: "ask",
			reason: "check",
			updatedInput: { command: "b" },
			blocked: false,
		});
	});

	it("keeps the last valid list of absolute watch paths", () => {
		const absolute = process.platform === "win32" ? "C:\\work\\a.txt" : "/work/a.txt";
		const verdict = aggregate("SessionStart", [
			success({ hookSpecificOutput: { watchPaths: [absolute] } }),
			success({ hookSpecificOutput: { watchPaths: ["relative.txt"] } }),
		]);
		expect(verdict.watchPaths).toEqual([absolute]);
	});
});

describe("runHook", () => {
	const dir = mkdtempSync(join(tmpdir(), "diffra-hooks-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const script = (name: string, body: string) => {
		const path = join(dir, name).replaceAll("\\", "/");
		writeFileSync(path, body);
		return `node "${path}"`;
	};
	const context = {
		cwd: dir,
		shellPath: undefined,
		registry: undefined as unknown as ModelRegistry,
		model: undefined,
	};
	const command = (text: string, timeoutMs = 20_000): HookConfig => ({
		type: "command",
		command: text,
		timeoutMs,
		async: false,
	});
	const input = { hook_event_name: "PreToolUse" as const, tool_name: "bash", tool_input: { command: "ls" } };

	it("passes the event on stdin and reads JSON from stdout", async () => {
		const hook = command(
			script(
				"echo.js",
				`let data = ""; process.stdin.on("data", (c) => (data += c)); process.stdin.on("end", () => { const event = JSON.parse(data); console.log(JSON.stringify({ systemMessage: event.tool_name + ":" + process.env.DIFFRA_PROJECT_DIR })); });`,
			),
		);
		const result = await runHook(hook, input, context);
		expect(result).toEqual({ kind: "success", hook, output: { systemMessage: `bash:${dir}` } });
	});

	it("treats exit code 2 as a block with stderr as the reason", async () => {
		const hook = command(script("block.js", `process.stderr.write("not allowed"); process.exit(2);`));
		expect(await runHook(hook, input, context)).toEqual({
			kind: "blocking",
			hook,
			output: { decision: "deny", reason: "not allowed" },
		});
	});

	it("turns other exit codes into warnings and plain text into context or messages", async () => {
		const failing = command(script("fail.js", `process.stderr.write("oops"); process.exit(1);`));
		expect(await runHook(failing, input, context)).toMatchObject({
			kind: "error",
			output: { systemMessage: "Warning: oops" },
		});
		const plain = command(script("plain.js", `console.log("remember the tests");`));
		expect(await runHook(plain, { hook_event_name: "SessionStart" }, context)).toMatchObject({
			kind: "success",
			output: { hookSpecificOutput: { additionalContext: "remember the tests" } },
		});
		expect(await runHook(plain, input, context)).toMatchObject({ output: { systemMessage: "remember the tests" } });
	});

	it("reports invalid JSON and timeouts as non-blocking errors", async () => {
		const broken = command(script("broken.js", `console.log("{not json");`));
		expect(await runHook(broken, input, context)).toMatchObject({
			kind: "error",
			message: "Hook printed invalid JSON",
		});
		const slow = command(script("slow.js", "setTimeout(() => {}, 10000);"), 300);
		expect(await runHook(slow, input, context)).toMatchObject({
			kind: "error",
			message: "Hook timed out after 0.3s",
		});
	});
});

describe("hooks settings merge", () => {
	it("runs the hooks of user and project settings, project first", () => {
		const root = mkdtempSync(join(tmpdir(), "diffra-hooks-settings-"));
		try {
			const agentDir = join(root, "agent");
			const project = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(project, ".diffra"), { recursive: true });
			const group = (command: string) => [{ hooks: [{ type: "command", command }] }];
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ hooks: { Stop: group("user.sh"), SessionStart: group("start.sh") } }),
			);
			writeFileSync(
				join(project, ".diffra", "settings.json"),
				JSON.stringify({ hooks: { Stop: group("project.sh") } }),
			);
			const hooks = SettingsManager.create(project, agentDir).getSettings().hooks;
			expect(hooks?.Stop?.map((entry) => entry.hooks[0].command)).toEqual(["project.sh", "user.sh"]);
			expect(hooks?.SessionStart).toHaveLength(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
