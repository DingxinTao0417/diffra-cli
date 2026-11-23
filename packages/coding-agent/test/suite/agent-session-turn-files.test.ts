import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@diffra-ai/ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	readTurnFileChanges,
	TURN_FILE_SNAPSHOT_MAX_BYTES,
	TURN_FILES_ENTRY,
	type UndoTurnResult,
} from "../../src/core/turn-files.ts";
import { createHarness, getUserTexts, type Harness, type HarnessOptions } from "./harness.ts";

function write(path: string, content: string): ToolCall {
	return fauxToolCall("write", { path, content });
}

function edit(path: string, oldText: string, newText: string): ToolCall {
	return fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
}

describe("AgentSession turn file changes", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
	});

	async function setup(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createHarness({ initialActiveToolNames: ["read", "edit", "write"], ...options });
		harnesses.push(harness);
		return harness;
	}

	function createPersistedSession(): SessionManager {
		const root = mkdtempSync(join(tmpdir(), "diffra-turn-files-"));
		tempDirs.push(root);
		return SessionManager.create(root, join(root, "sessions"));
	}

	function file(harness: Harness, name: string): string {
		return join(harness.tempDir, name);
	}

	/** Run one turn whose first response makes `calls`; `after` runs before the final response. */
	async function runTurn(harness: Harness, prompt: string, calls: ToolCall[], after?: () => void): Promise<string> {
		harness.appendResponses([
			fauxAssistantMessage(calls, { stopReason: "toolUse" }),
			() => {
				after?.();
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt(prompt);
		return lastUserEntryId(harness.sessionManager);
	}

	function lastUserEntryId(sessionManager: SessionManager): string {
		const entry = sessionManager
			.getBranch()
			.findLast((candidate) => candidate.type === "message" && candidate.message.role === "user");
		if (!entry) throw new Error("No user message");
		return entry.id;
	}

	/** A turn that adds a.txt, modifies b.txt and deletes c.txt, the last one as a shell command would. */
	async function runMixedTurn(harness: Harness): Promise<string> {
		writeFileSync(file(harness, "b.txt"), "one\ntwo\nthree\n");
		writeFileSync(file(harness, "c.txt"), "keep\n");
		return runTurn(
			harness,
			"change files",
			[write("a.txt", "alpha\nbeta\n"), edit("b.txt", "two", "TWO\nmore"), write("c.txt", "gone\n")],
			() => rmSync(file(harness, "c.txt")),
		);
	}

	describe("recording", () => {
		it("records the files a turn added, modified and deleted, with line counts, and announces them", async () => {
			const harness = await setup();
			const turnId = await runMixedTurn(harness);

			const turns = harness.session.getTurnFileChanges();
			expect(turns).toEqual([
				{
					turnId,
					undone: false,
					files: [
						{ path: file(harness, "a.txt"), kind: "added", additions: 2, deletions: 0, undoable: true },
						{ path: file(harness, "b.txt"), kind: "modified", additions: 2, deletions: 1, undoable: true },
						{ path: file(harness, "c.txt"), kind: "deleted", additions: 0, deletions: 1, undoable: true },
					],
				},
			]);
			expect(harness.eventsOfType("turn_files").map((event) => event.turn)).toEqual(turns);
			// The event comes before the run settles, so a host can show the card at once.
			const types = harness.events.map((event) => event.type);
			expect(types.indexOf("turn_files")).toBeLessThan(types.lastIndexOf("agent_settled"));
		});

		it("records nothing for blocked calls, failed calls and writes that leave a file as it was", async () => {
			const harness = await setup({
				extensionFactories: [
					(diffra) => {
						diffra.on("tool_call", (event) =>
							event.toolName === "write" && event.input.path === "blocked.txt"
								? { block: true, reason: "denied" }
								: undefined,
						);
					},
				],
			});
			await harness.session.bindExtensions({});
			writeFileSync(file(harness, "b.txt"), "same\n");

			await runTurn(harness, "try", [
				write("blocked.txt", "x"),
				edit("b.txt", "not in the file", "y"),
				write("b.txt", "same\n"),
			]);

			expect(existsSync(file(harness, "blocked.txt"))).toBe(false);
			expect(harness.session.getTurnFileChanges()).toEqual([]);
			expect(harness.eventsOfType("turn_files")).toEqual([]);
		});

		it("counts steering messages sent during a run as part of its turn", async () => {
			const harness = await setup();
			harness.appendResponses([
				async () => {
					await harness.session.steer("also write b");
					return fauxAssistantMessage([write("a.txt", "a\n")], { stopReason: "toolUse" });
				},
				fauxAssistantMessage([write("b.txt", "b\n")], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("write a");

			const userEntries = harness.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "message" && entry.message.role === "user");
			expect(userEntries).toHaveLength(2);
			const turns = harness.session.getTurnFileChanges();
			expect(turns.map((turn) => turn.turnId)).toEqual([userEntries[0].id]);
			expect(turns[0].files.map((change) => change.path)).toEqual([file(harness, "a.txt"), file(harness, "b.txt")]);
		});

		// The run still counts as streaming while it records its files, after its loop stopped reading the queue.
		it("runs a prompt sent while the turn's files are recorded once the run settles", async () => {
			const harness = await setup();
			harness.session.subscribe((event) => {
				if (event.type === "turn_files") void harness.session.prompt("next", { streamingBehavior: "steer" });
			});
			harness.appendResponses([
				fauxAssistantMessage([write("a.txt", "a\n")], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("answered next"),
			]);

			await harness.session.prompt("write");

			expect(getUserTexts(harness)).toEqual(["write", "next"]);
			expect(harness.session.getSteeringMessages()).toEqual([]);
			expect(harness.session.isIdle).toBe(true);
		});

		it("delivers a custom message sent while the turn's files are recorded once the run settles", async () => {
			const harness = await setup();
			harness.session.subscribe((event) => {
				if (event.type === "turn_files") {
					void harness.session.sendCustomMessage(
						{ customType: "note", content: "command ended", display: true },
						{ triggerTurn: true },
					);
				}
			});
			harness.appendResponses([
				fauxAssistantMessage([write("a.txt", "a\n")], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("saw the note"),
			]);

			await harness.session.prompt("write");

			const branch = harness.sessionManager.getBranch();
			const note = branch.findIndex((entry) => entry.type === "custom_message" && entry.customType === "note");
			expect(note).toBeGreaterThan(-1);
			expect(branch.slice(note + 1)).toEqual([
				expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "assistant" }) }),
			]);
			expect(harness.session.isIdle).toBe(true);
		});
	});

	describe("undo", () => {
		it("deletes added files, restores modified and deleted ones, and marks the turn undone", async () => {
			const harness = await setup();
			const turnId = await runMixedTurn(harness);

			const result = await harness.session.undoTurn(turnId);

			expect(result).toEqual({
				kind: "undone",
				paths: [file(harness, "a.txt"), file(harness, "b.txt"), file(harness, "c.txt")],
			});
			expect(existsSync(file(harness, "a.txt"))).toBe(false);
			expect(readFileSync(file(harness, "b.txt"), "utf-8")).toBe("one\ntwo\nthree\n");
			expect(readFileSync(file(harness, "c.txt"), "utf-8")).toBe("keep\n");
			expect(harness.session.getTurnFileChanges()[0].undone).toBe(true);
			expect(harness.eventsOfType("turn_files").map((event) => event.turn.undone)).toEqual([false, true]);
		});

		it("restores bytes exactly, including line endings and a BOM", async () => {
			const harness = await setup();
			const original = "﻿first\r\nsecond\r\n";
			writeFileSync(file(harness, "crlf.txt"), original);
			const turnId = await runTurn(harness, "edit", [edit("crlf.txt", "second", "changed")]);
			expect(readFileSync(file(harness, "crlf.txt"), "utf-8")).toBe("﻿first\r\nchanged\r\n");

			expect((await harness.session.undoTurn(turnId)).kind).toBe("undone");

			expect(readFileSync(file(harness, "crlf.txt"), "utf-8")).toBe(original);
		});
	});

	describe("refusals", () => {
		function refused(reason: Extract<UndoTurnResult, { kind: "refused" }>["reason"], paths: string[] = []) {
			return { kind: "refused", reason, paths };
		}

		it("refuses a turn that is not on the branch", async () => {
			const harness = await setup();
			expect(await harness.session.undoTurn("no-such-turn")).toEqual(refused("not-found"));
		});

		it("refuses while a run is active", async () => {
			const harness = await setup();
			const turnId = await runTurn(harness, "write", [write("a.txt", "a\n")]);
			let during: Promise<UndoTurnResult> | undefined;
			harness.appendResponses([
				() => {
					during = harness.session.undoTurn(turnId);
					return fauxAssistantMessage("busy");
				},
			]);
			await harness.session.prompt("next");

			expect(await during).toEqual(refused("running"));
			expect(existsSync(file(harness, "a.txt"))).toBe(true);
		});

		it("refuses a turn that was already undone, also when calls overlap", async () => {
			const harness = await setup();
			const turnId = await runTurn(harness, "write", [write("a.txt", "a\n")]);

			const [first, second] = await Promise.all([
				harness.session.undoTurn(turnId),
				harness.session.undoTurn(turnId),
			]);

			expect(first.kind).toBe("undone");
			expect(second).toEqual(refused("already-undone"));
		});

		it("refuses while a later turn that was not undone changed the same files", async () => {
			const harness = await setup();
			const first = await runTurn(harness, "write", [write("a.txt", "a\n"), write("b.txt", "b\n")]);
			const second = await runTurn(harness, "edit", [edit("a.txt", "a", "A")]);

			expect(await harness.session.undoTurn(first)).toEqual(refused("later-turn", [file(harness, "a.txt")]));
			expect(readFileSync(file(harness, "a.txt"), "utf-8")).toBe("A\n");

			expect((await harness.session.undoTurn(second)).kind).toBe("undone");
			expect(readFileSync(file(harness, "a.txt"), "utf-8")).toBe("a\n");
			expect((await harness.session.undoTurn(first)).kind).toBe("undone");
			expect(existsSync(file(harness, "a.txt"))).toBe(false);
			expect(existsSync(file(harness, "b.txt"))).toBe(false);
		});

		it("refuses when a file on disk no longer matches the end of the turn", async () => {
			const harness = await setup();
			const turnId = await runTurn(harness, "write", [write("a.txt", "a\n"), write("b.txt", "b\n")]);
			writeFileSync(file(harness, "b.txt"), "changed by the user\n");

			expect(await harness.session.undoTurn(turnId)).toEqual(refused("changed-on-disk", [file(harness, "b.txt")]));
			expect(readFileSync(file(harness, "a.txt"), "utf-8")).toBe("a\n");
			expect(readFileSync(file(harness, "b.txt"), "utf-8")).toBe("changed by the user\n");
		});

		it("records files too large to snapshot as not undoable and refuses to undo their turn", async () => {
			const harness = await setup();
			writeFileSync(file(harness, "big.txt"), "x".repeat(TURN_FILE_SNAPSHOT_MAX_BYTES + 1));
			const turnId = await runTurn(harness, "write", [write("big.txt", "small\n"), write("a.txt", "a\n")]);

			expect(harness.session.getTurnFileChanges()[0].files).toEqual([
				{ path: file(harness, "a.txt"), kind: "added", additions: 1, deletions: 0, undoable: true },
				{ path: file(harness, "big.txt"), kind: "modified", additions: 0, deletions: 0, undoable: false },
			]);
			expect(await harness.session.undoTurn(turnId)).toEqual(refused("not-undoable", [file(harness, "big.txt")]));
			expect(readFileSync(file(harness, "big.txt"), "utf-8")).toBe("small\n");
			expect(existsSync(file(harness, "a.txt"))).toBe(true);
		});
	});

	describe("persistence", () => {
		it("keeps snapshots next to the session file, not in it, and reads records after reopening", async () => {
			const harness = await setup({ sessionManager: createPersistedSession() });
			writeFileSync(file(harness, "b.txt"), "original secret\n");
			const turnId = await runTurn(harness, "change", [
				write("a.txt", "added secret\n"),
				edit("b.txt", "original", "edited"),
			]);
			const sessionFile = harness.sessionManager.getSessionFile() as string;

			const recordLine = readFileSync(sessionFile, "utf-8")
				.split("\n")
				.find((line) => line.includes(TURN_FILES_ENTRY));
			expect(recordLine).toBeDefined();
			expect(recordLine).not.toContain("secret");
			const snapshotDir = sessionFile.replace(/\.jsonl$/, ".snapshots");
			const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
			expect(readdirSync(snapshotDir).sort()).toEqual(
				[sha256("added secret\n"), sha256("original secret\n"), sha256("edited secret\n")].sort(),
			);

			const reopened = await setup({ sessionManager: SessionManager.open(sessionFile) });
			expect(reopened.session.getTurnFileChanges()).toEqual(harness.session.getTurnFileChanges());
			expect((await reopened.session.undoTurn(turnId)).kind).toBe("undone");
			expect(existsSync(file(harness, "a.txt"))).toBe(false);
			expect(readFileSync(file(harness, "b.txt"), "utf-8")).toBe("original secret\n");
			expect(readTurnFileChanges(SessionManager.open(sessionFile).getBranch())[0].undone).toBe(true);
		});

		it("reports a record it cannot store to the error listeners and still settles the run", async () => {
			const harness = await setup({ sessionManager: createPersistedSession() });
			const errors: string[] = [];
			await harness.session.bindExtensions({ onError: (error) => errors.push(`${error.event}: ${error.error}`) });
			const sessionFile = harness.sessionManager.getSessionFile() as string;
			// A file where the snapshot folder belongs makes storing the snapshots fail.
			writeFileSync(sessionFile.replace(/\.jsonl$/, ".snapshots"), "");

			await runTurn(harness, "write", [write("a.txt", "a\n")]);

			expect(errors).toEqual([expect.stringMatching(/^turn_files: /)]);
			expect(harness.session.getTurnFileChanges()).toEqual([]);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
			expect(harness.session.isIdle).toBe(true);
		});

		it("refuses as not undoable when a snapshot was lost", async () => {
			const harness = await setup({ sessionManager: createPersistedSession() });
			writeFileSync(file(harness, "b.txt"), "before\n");
			const turnId = await runTurn(harness, "edit", [edit("b.txt", "before", "after")]);
			const sessionFile = harness.sessionManager.getSessionFile() as string;
			rmSync(sessionFile.replace(/\.jsonl$/, ".snapshots"), { recursive: true });

			expect(await harness.session.undoTurn(turnId)).toEqual({
				kind: "refused",
				reason: "not-undoable",
				paths: [file(harness, "b.txt")],
			});
			expect(readFileSync(file(harness, "b.txt"), "utf-8")).toBe("after\n");
		});
	});

	describe("branches", () => {
		it("reads records from the current branch only", async () => {
			const harness = await setup();
			const first = await runTurn(harness, "first", [write("a.txt", "a\n")]);
			const second = await runTurn(harness, "second", [write("b.txt", "b\n")]);
			expect(harness.session.getTurnFileChanges().map((turn) => turn.turnId)).toEqual([first, second]);

			await harness.session.navigateTree(second);

			expect(harness.session.getTurnFileChanges().map((turn) => turn.turnId)).toEqual([first]);
			expect(await harness.session.undoTurn(second)).toEqual({ kind: "refused", reason: "not-found", paths: [] });
			// The later turn is not on this branch, so it does not block the first one.
			expect((await harness.session.undoTurn(first)).kind).toBe("undone");
			expect(existsSync(file(harness, "a.txt"))).toBe(false);
		});

		it("lets a fork of a persisted session undo turns it copied, with the parent's snapshots", async () => {
			const harness = await setup({ sessionManager: createPersistedSession() });
			writeFileSync(file(harness, "b.txt"), "before\n");
			const turnId = await runTurn(harness, "edit", [edit("b.txt", "before", "after")]);

			const fork = SessionManager.open(harness.sessionManager.getSessionFile() as string);
			const forkFile = fork.createBranchedSession(fork.getLeafId() as string);
			const forked = await setup({ sessionManager: SessionManager.open(forkFile as string) });

			expect(forked.session.getTurnFileChanges()).toEqual(harness.session.getTurnFileChanges());
			expect((await forked.session.undoTurn(turnId)).kind).toBe("undone");
			expect(readFileSync(file(harness, "b.txt"), "utf-8")).toBe("before\n");
			// The undo belongs to the fork's branch.
			expect(harness.session.getTurnFileChanges()[0].undone).toBe(false);
		});
	});
});
