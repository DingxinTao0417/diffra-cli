/**
 * Per-turn file snapshots. A turn is one agent run, from the message that starts it until the session
 * settles. While it runs, the built-in edit and write tools report each file before their first write to
 * it; when it ends, the files that differ from that state are recorded on the session branch, with
 * content-addressed snapshots of their content before and after, so the turn can be undone. Shell commands
 * are not tracked: a file only a command changed is not recorded, though the end state of a recorded file
 * includes what commands did to it during the turn.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionEntry, SessionManager } from "./session-manager.ts";
import { countChangedLines } from "./tools/edit-diff.ts";

/** A file one turn changed. */
export type TurnFileChange = {
	/** Absolute path. */
	path: string;
	kind: "added" | "modified" | "deleted";
	/** Lines added and removed; both 0 when either side is binary or too large to snapshot. */
	additions: number;
	deletions: number;
	/** False when either side was too large to snapshot. */
	undoable: boolean;
};

/** The files one turn changed. */
export type TurnFileChanges = {
	/** Session entry id of the message that started the turn. */
	turnId: string;
	files: TurnFileChange[];
	/** Whether the turn was undone on the current branch. */
	undone: boolean;
};

/** Outcome of undoing a turn. A refusal changes no file; its `paths` are the files that caused it. */
export type UndoTurnResult =
	| { kind: "undone"; paths: string[] }
	| {
			kind: "refused";
			reason: "running" | "not-found" | "already-undone" | "later-turn" | "changed-on-disk" | "not-undoable";
			paths: string[];
	  };

/** Custom entry type of the record of the files a turn changed. */
export const TURN_FILES_ENTRY = "diffra.turn-files";

/** Custom entry type that marks a turn's file changes undone on the branch. */
export const TURN_FILES_UNDO_ENTRY = "diffra.turn-files-undo";

/** Larger files are recorded without a snapshot, so the turn that changed one cannot be undone. */
export const TURN_FILE_SNAPSHOT_MAX_BYTES = 1024 * 1024;

// The recorded shapes are stored in session files: changing them needs a migration.

/** A file's state in a record: missing, a snapshot named by the SHA-256 of its bytes, or too large to snapshot. */
type RecordedFileState =
	| { kind: "missing" }
	| { kind: "snapshot"; sha256: string }
	| { kind: "too-large"; size: number };

/** A changed file in a record. */
type RecordedFileChange = {
	path: string;
	before: RecordedFileState;
	after: RecordedFileState;
	additions: number;
	deletions: number;
};

/**
 * Data of a `diffra.turn-files` entry. Snapshots are files in `snapshotDir`, an absolute path so that forks
 * of the session find them, or are held in memory for in-memory sessions, which have no `snapshotDir`.
 */
export type TurnFilesData = { turnId: string; snapshotDir?: string; files: RecordedFileChange[] };

/** Data of a `diffra.turn-files-undo` entry. */
type TurnFilesUndoData = { turnId: string };

/** A file's state on disk: missing, its bytes, or its size when it is too large to snapshot. */
type FileState = { kind: "missing" } | { kind: "content"; bytes: Buffer } | { kind: "too-large"; size: number };

/** The files the built-in edit and write tools write during one turn, with their state before the first write. */
export class TurnFileRecorder {
	private readonly _before = new Map<string, FileState>();

	/**
	 * Snapshot `path` before the turn first writes it. Tools call this in the file's mutation queue, so calls
	 * for one path do not overlap.
	 */
	async beforeWrite(path: string): Promise<void> {
		if (this._before.has(path)) return;
		this._before.set(path, await readFileState(path));
	}

	/**
	 * Store snapshots of the files that differ from their state before the turn and return the turn's record,
	 * sorted by path, or undefined when no file differs.
	 */
	async record(turnId: string, sessionManager: SessionManager): Promise<TurnFilesData | undefined> {
		const snapshotDir = getSnapshotDir(sessionManager);
		const store = (state: FileState) => storeFileState(state, snapshotDir, sessionManager);
		const files: RecordedFileChange[] = [];
		// Parallel tool calls write in any order, so the order of first writes is not stable.
		const written = [...this._before].sort(([left], [right]) => left.localeCompare(right));
		for (const [path, before] of written) {
			const after = await readFileState(path);
			if (sameFileState(before, after)) continue;
			files.push({ path, before: await store(before), after: await store(after), ...countFileLines(before, after) });
		}
		if (files.length === 0) return undefined;
		return snapshotDir === undefined ? { turnId, files } : { turnId, snapshotDir, files };
	}
}

/** `operations` with each write first reported to the recorder of the running turn, when a turn runs. */
export function recordTurnFileWrites<T extends { writeFile: (absolutePath: string, content: string) => Promise<void> }>(
	operations: T,
	getRecorder: () => TurnFileRecorder | undefined,
): T {
	return {
		...operations,
		writeFile: async (absolutePath: string, content: string) => {
			await getRecorder()?.beforeWrite(absolutePath);
			await operations.writeFile(absolutePath, content);
		},
	};
}

/** The files each turn on `branch` changed, oldest first. */
export function readTurnFileChanges(branch: readonly SessionEntry[]): TurnFileChanges[] {
	return readTurnRecords(branch).map(({ data, undone }) => ({
		turnId: data.turnId,
		files: data.files.map((file) => ({
			path: file.path,
			kind: file.before.kind === "missing" ? "added" : file.after.kind === "missing" ? "deleted" : "modified",
			additions: file.additions,
			deletions: file.deletions,
			undoable: isUndoable(file),
		})),
		undone,
	}));
}

/**
 * Restore the files the turn `turnId` on the branch changed to their state before it, deleting files it
 * added. Refuses, changing nothing, when the turn is not on the branch or already undone, when one of its
 * files cannot be undone, when a later turn that was not undone changed one of its files, or when a file on
 * disk differs from the turn's end state. The caller records the undo on the branch.
 */
export async function undoTurnFiles(turnId: string, sessionManager: SessionManager): Promise<UndoTurnResult> {
	const records = readTurnRecords(sessionManager.getBranch());
	const index = records.findIndex((record) => record.data.turnId === turnId);
	if (index === -1) return { kind: "refused", reason: "not-found", paths: [] };
	const { data, undone } = records[index];
	if (undone) return { kind: "refused", reason: "already-undone", paths: [] };
	const notUndoable = data.files.filter((file) => !isUndoable(file)).map((file) => file.path);
	if (notUndoable.length > 0) return { kind: "refused", reason: "not-undoable", paths: notUndoable };
	const laterPaths = new Set(
		records.slice(index + 1).flatMap((record) => (record.undone ? [] : record.data.files.map((file) => file.path))),
	);
	const conflicts = data.files.filter((file) => laterPaths.has(file.path)).map((file) => file.path);
	if (conflicts.length > 0) return { kind: "refused", reason: "later-turn", paths: conflicts };
	const changed: string[] = [];
	for (const file of data.files) {
		if (!matchesRecordedState(await readFileState(file.path), file.after)) changed.push(file.path);
	}
	if (changed.length > 0) return { kind: "refused", reason: "changed-on-disk", paths: changed };
	return await restoreFiles(data, sessionManager);
}

/** A file to restore: delete it, or write its content from before the turn. */
type Restore = { kind: "delete"; path: string } | { kind: "write"; path: string; bytes: Buffer };

/**
 * Write back the state of the record's files before the turn. Every snapshot loads before a file changes,
 * so a lost snapshot refuses the undo instead of leaving it half done.
 */
async function restoreFiles(data: TurnFilesData, sessionManager: SessionManager): Promise<UndoTurnResult> {
	const restores: Restore[] = [];
	const lost: string[] = [];
	for (const { path, before } of data.files) {
		if (before.kind !== "snapshot") {
			restores.push({ kind: "delete", path });
			continue;
		}
		const bytes = await loadSnapshot(before.sha256, data.snapshotDir, sessionManager);
		if (bytes) restores.push({ kind: "write", path, bytes });
		else lost.push(path);
	}
	if (lost.length > 0) return { kind: "refused", reason: "not-undoable", paths: lost };
	for (const restore of restores) {
		if (restore.kind === "delete") {
			await rm(restore.path, { force: true });
		} else {
			await mkdir(dirname(restore.path), { recursive: true });
			await writeFile(restore.path, restore.bytes);
		}
	}
	return { kind: "undone", paths: data.files.map((file) => file.path) };
}

/** The records on `branch`, oldest first, with whether each was undone on it. */
function readTurnRecords(branch: readonly SessionEntry[]): Array<{ data: TurnFilesData; undone: boolean }> {
	const records: TurnFilesData[] = [];
	const undone = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom") continue;
		if (entry.customType === TURN_FILES_ENTRY) records.push(entry.data as TurnFilesData);
		else if (entry.customType === TURN_FILES_UNDO_ENTRY) undone.add((entry.data as TurnFilesUndoData).turnId);
	}
	return records.map((data) => ({ data, undone: undone.has(data.turnId) }));
}

function isUndoable(file: RecordedFileChange): boolean {
	return file.before.kind !== "too-large" && file.after.kind !== "too-large";
}

async function readFileState(path: string): Promise<FileState> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch (error) {
		if (isMissingPathError(error)) return { kind: "missing" };
		throw error;
	}
	if (size > TURN_FILE_SNAPSHOT_MAX_BYTES) return { kind: "too-large", size };
	return { kind: "content", bytes: await readFile(path) };
}

function isMissingPathError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** Whether two states are known to be equal. Files too large to snapshot never are. */
function sameFileState(a: FileState, b: FileState): boolean {
	if (a.kind === "missing" || b.kind === "missing") return a.kind === b.kind;
	return a.kind === "content" && b.kind === "content" && a.bytes.equals(b.bytes);
}

function matchesRecordedState(state: FileState, recorded: RecordedFileState): boolean {
	switch (recorded.kind) {
		case "missing":
			return state.kind === "missing";
		case "snapshot":
			return state.kind === "content" && hashBytes(state.bytes) === recorded.sha256;
		case "too-large":
			return false;
	}
}

/** Lines added and removed between two states; both 0 when either side is binary or too large. */
function countFileLines(before: FileState, after: FileState): { additions: number; deletions: number } {
	const oldText = textOf(before);
	const newText = textOf(after);
	if (oldText === undefined || newText === undefined) return { additions: 0, deletions: 0 };
	return countChangedLines(oldText, newText);
}

/** The text of a state: empty when missing, undefined when too large or binary (holding a NUL byte). */
function textOf(state: FileState): string | undefined {
	switch (state.kind) {
		case "missing":
			return "";
		case "too-large":
			return undefined;
		case "content":
			return state.bytes.includes(0) ? undefined : state.bytes.toString("utf-8");
	}
}

/** The folder next to the session file that holds its snapshots, or undefined for an in-memory session. */
function getSnapshotDir(sessionManager: SessionManager): string | undefined {
	const sessionFile = sessionManager.isPersisted() ? sessionManager.getSessionFile() : undefined;
	return sessionFile === undefined ? undefined : `${sessionFile.replace(/\.jsonl$/, "")}.snapshots`;
}

/**
 * Snapshots of in-memory sessions, by the session manager that owns them. A fork of an in-memory session
 * keeps its manager, so it finds the snapshots of the turns it copied.
 */
const memorySnapshots = new WeakMap<SessionManager, Map<string, Buffer>>();

/** Keep the content of `state` as a snapshot and return its recorded form. */
async function storeFileState(
	state: FileState,
	snapshotDir: string | undefined,
	sessionManager: SessionManager,
): Promise<RecordedFileState> {
	if (state.kind !== "content") return state;
	const sha256 = hashBytes(state.bytes);
	if (snapshotDir === undefined) {
		let snapshots = memorySnapshots.get(sessionManager);
		if (!snapshots) {
			snapshots = new Map();
			memorySnapshots.set(sessionManager, snapshots);
		}
		snapshots.set(sha256, state.bytes);
	} else {
		await writeSnapshotFile(join(snapshotDir, sha256), state.bytes);
	}
	return { kind: "snapshot", sha256 };
}

/**
 * Write a snapshot file unless it exists. Writing a temporary file and renaming it keeps a crash from
 * leaving a partial snapshot under the hash.
 */
async function writeSnapshotFile(path: string, bytes: Buffer): Promise<void> {
	try {
		await stat(path);
		return;
	} catch (error) {
		if (!isMissingPathError(error)) throw error;
	}
	await mkdir(dirname(path), { recursive: true });
	const temporaryPath = `${path}.tmp`;
	await writeFile(temporaryPath, bytes);
	await rename(temporaryPath, path);
}

/** The bytes of a snapshot, or undefined when it is lost or a snapshot file no longer matches its hash. */
async function loadSnapshot(
	sha256: string,
	snapshotDir: string | undefined,
	sessionManager: SessionManager,
): Promise<Buffer | undefined> {
	if (snapshotDir === undefined) return memorySnapshots.get(sessionManager)?.get(sha256);
	try {
		const bytes = await readFile(join(snapshotDir, sha256));
		return hashBytes(bytes) === sha256 ? bytes : undefined;
	} catch (error) {
		if (isMissingPathError(error)) return undefined;
		throw error;
	}
}

function hashBytes(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}
