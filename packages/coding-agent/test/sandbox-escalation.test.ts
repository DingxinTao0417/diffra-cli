import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext, ExtensionToolContext } from "../src/core/extensions/types.ts";
import { enforceSandboxWrite, withUnsandboxedRetry } from "../src/core/sandbox/escalation.ts";
import type { SandboxPolicy } from "../src/core/sandbox/policy.ts";
import { type BashOperations, createBashToolDefinition } from "../src/core/tools/bash.ts";

const cwd = join("/", "work", "app");
const policy: SandboxPolicy = {
	kind: "workspace-write",
	network: false,
	windowsBackend: "unelevated",
	writableFolders: [{ path: cwd, protectedPaths: [join(cwd, ".git")] }],
};
const ctx = {} as ExtensionContext;

describe("enforceSandboxWrite", () => {
	it("asks for a denied write and lets it through only when allowed", async () => {
		const target = join(cwd, ".git", "config");
		const escalate = vi.fn(async () => true);
		await enforceSandboxWrite({ policy: () => policy, escalate }, cwd, target, ctx);
		expect(escalate).toHaveBeenCalledWith(
			{ kind: "write", path: target, reason: expect.stringContaining("read-only") },
			ctx,
		);
		await expect(
			enforceSandboxWrite({ policy: () => policy, escalate: async () => false }, cwd, target, ctx),
		).rejects.toThrow(/read-only/);
	});

	it("does not ask for an allowed write or without a sandbox", async () => {
		const escalate = vi.fn(async () => false);
		await enforceSandboxWrite({ policy: () => policy, escalate }, cwd, join(cwd, "notes.txt"), ctx);
		await enforceSandboxWrite({ policy: () => undefined, escalate }, cwd, "/etc/hosts", ctx);
		await enforceSandboxWrite(undefined, cwd, "/etc/hosts", ctx);
		expect(escalate).not.toHaveBeenCalled();
	});
});

function fakeOperations(exitCode: number, output: string): BashOperations & { calls: number } {
	const operations = {
		calls: 0,
		exec: async (_command: string, _cwd: string, options: { onData: (data: Buffer) => void }) => {
			operations.calls++;
			options.onData(Buffer.from(output));
			return { exitCode };
		},
	};
	return operations;
}

async function run(operations: BashOperations): Promise<{ exitCode: number | null; output: string }> {
	let output = "";
	const result = await operations.exec("touch /etc/x", cwd, {
		onData: (data) => {
			output += data.toString();
		},
	});
	return { exitCode: result.exitCode, output };
}

describe("bash tool escalation", () => {
	it("does not ask about a failure while the sandbox is off", async () => {
		const escalate = vi.fn(async () => true);
		const tool = createBashToolDefinition(process.cwd(), {
			sandbox: { policy: () => undefined, escalate },
			exposeSessionEnvironment: false,
		});
		const result = await tool.execute(
			"call",
			{ command: "echo 'cp: x: Permission denied'; exit 1" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		expect(result.isError).toBe(true);
		expect(escalate).not.toHaveBeenCalled();
	});
});

describe("withUnsandboxedRetry", () => {
	it("runs a denied command again without the sandbox when allowed", async () => {
		const sandboxed = fakeOperations(1, "touch: /etc/x: Operation not permitted\n");
		const unsandboxed = fakeOperations(0, "done\n");
		const approve = vi.fn(async () => true);
		const result = await run(withUnsandboxedRetry(sandboxed, unsandboxed, approve));
		expect(approve).toHaveBeenCalledWith("touch /etc/x");
		expect(result.exitCode).toBe(0);
		expect(result.output).toMatch(/Operation not permitted[\s\S]*Running it again without the sandbox[\s\S]*done/);
	});

	it("counts Windows TLS refusing the sandbox token as a denial", async () => {
		const approve = vi.fn(async () => false);
		const output = "curl: (35) schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)\n";
		await run(withUnsandboxedRetry(fakeOperations(35, output), fakeOperations(0, ""), approve));
		expect(approve).toHaveBeenCalledWith("touch /etc/x");
	});

	it("keeps the denial and tells the model when the user declines", async () => {
		const unsandboxed = fakeOperations(0, "done\n");
		const result = await run(
			withUnsandboxedRetry(fakeOperations(1, "Access is denied.\r\n"), unsandboxed, async () => false),
		);
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("The sandbox probably blocked this command");
		expect(unsandboxed.calls).toBe(0);
	});

	it("does not ask for successes, ordinary failures, or commands that cannot run", async () => {
		const approve = vi.fn(async () => true);
		const unsandboxed = fakeOperations(0, "");
		await run(withUnsandboxedRetry(fakeOperations(0, "permission denied in a log line"), unsandboxed, approve));
		await run(withUnsandboxedRetry(fakeOperations(1, "3 tests failed"), unsandboxed, approve));
		await run(withUnsandboxedRetry(fakeOperations(127, "bash: foo: Permission denied"), unsandboxed, approve));
		expect(approve).not.toHaveBeenCalled();
		expect(unsandboxed.calls).toBe(0);
	});
});
