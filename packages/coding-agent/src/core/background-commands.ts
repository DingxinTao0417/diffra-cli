/**
 * Background shell commands of one session: `bash` and `powershell` calls with `run_in_background` start
 * them, `bash_output` reads them, `task_stop` and hosts stop them, and disposing the session kills them.
 * Each command keeps a bounded tail of its output in memory and its full output in a file.
 */

import { randomBytes } from "node:crypto";
import type { WriteStream } from "node:fs";
import { createOutputFileStream } from "../utils/output-files.ts";

/** Where a background command is: running, exited by itself, stopped, or failed to run or finish. */
export type BackgroundCommandStatus = "running" | "exited" | "stopped" | "failed";

/** A background shell command. Values handed out are snapshots; later changes do not show in them. */
export interface BackgroundCommand {
	id: string;
	/** The `bash` or `powershell` call that started it. */
	toolCallId: string;
	command: string;
	cwd: string;
	shell: "bash" | "powershell";
	status: BackgroundCommandStatus;
	/** The exit code of an exited command; null otherwise. */
	exitCode: number | null;
	startedAt: number;
	endedAt?: number;
	/** Why the command failed, for status `failed`. */
	error?: string;
	/** The full output, written as it arrives. Unset once writing it failed. */
	outputFile?: string;
}

/** Runs a command, streaming its output to `onData`, until it exits; rejects once `signal` aborts it. */
export type BackgroundCommandRun = (
	onData: (data: Buffer) => void,
	signal: AbortSignal,
) => Promise<{ exitCode: number | null }>;

/** Receives the events of a session's background commands. */
export interface BackgroundCommandListener {
	onStart(command: BackgroundCommand): void;
	/** New output of a running command, coalesced to at most one call per command every 100 ms. */
	onOutput(id: string, chunk: string): void;
	onEnd(command: BackgroundCommand): void;
}

/** What a command wrote since the previous `readNew()` of it, and its state. */
export interface BackgroundCommandRead {
	command: BackgroundCommand;
	output: string;
	/** Characters of that output the memory buffer no longer holds; the output file still has them. */
	droppedChars: number;
}

interface Entry {
	/** Live state, copied whenever it is handed out. */
	record: BackgroundCommand;
	controller: AbortController;
	/** Settles with the final snapshot once the command ended and its output file is closed. */
	ended: Promise<BackgroundCommand>;
	decoder: InstanceType<typeof TextDecoder>;
	file: WriteStream | undefined;
	/** The end of the decoded output: at most `MAX_BUFFERED_CHARS`, and at least half of that once more was written. */
	tail: string;
	/** How many characters of output came before `tail`. */
	tailStart: number;
	totalChars: number;
	/** How many characters of output `readNew()` returned so far. */
	readChars: number;
	/** Output not yet reported to `onOutput`. */
	pending: string;
	flushTimer: NodeJS.Timeout | undefined;
}

const MAX_BUFFERED_CHARS = 512 * 1024;

const OUTPUT_EVENT_INTERVAL_MS = 100;

/** The background commands of one session. */
export class BackgroundCommands {
	private readonly entries = new Map<string, Entry>();
	private readonly listener: BackgroundCommandListener;
	private disposed = false;

	constructor(listener: BackgroundCommandListener) {
		this.listener = listener;
	}

	/** Start a command without waiting for it, and return its snapshot. */
	start(
		fields: Pick<BackgroundCommand, "toolCallId" | "command" | "cwd" | "shell">,
		run: BackgroundCommandRun,
	): BackgroundCommand {
		const id = `${fields.shell}-${randomBytes(4).toString("hex")}`;
		const output = createOutputFileStream(`diffra-${fields.shell}-background`, ".log");
		const ended = Promise.withResolvers<BackgroundCommand>();
		const entry: Entry = {
			record: { ...fields, id, status: "running", exitCode: null, startedAt: Date.now(), outputFile: output.path },
			controller: new AbortController(),
			ended: ended.promise,
			decoder: new TextDecoder(),
			file: output.stream,
			tail: "",
			tailStart: 0,
			totalChars: 0,
			readChars: 0,
			pending: "",
			flushTimer: undefined,
		};
		// A command can outlive a full disk. It keeps running with its output in memory, and an unhandled
		// stream error would crash the host.
		output.stream.on("error", () => {
			entry.file = undefined;
			entry.record.outputFile = undefined;
		});
		this.entries.set(id, entry);
		this.listener.onStart({ ...entry.record });
		void this.run(entry, run).then((final) => {
			ended.resolve(final);
			if (!this.disposed) this.listener.onEnd({ ...final });
		});
		return { ...entry.record };
	}

	/** How many commands this session started. */
	get size(): number {
		return this.entries.size;
	}

	list(): BackgroundCommand[] {
		return [...this.entries.values()].map((entry) => ({ ...entry.record }));
	}

	get(id: string): BackgroundCommand | undefined {
		const entry = this.entries.get(id);
		return entry && { ...entry.record };
	}

	/** The end of a command's output held in memory. */
	readTail(id: string): string | undefined {
		return this.entries.get(id)?.tail;
	}

	/** Output since the previous `readNew()` of the command; the next call continues after it. */
	readNew(id: string): BackgroundCommandRead | undefined {
		const entry = this.entries.get(id);
		if (!entry) return undefined;
		const from = Math.max(entry.readChars, entry.tailStart);
		const read: BackgroundCommandRead = {
			command: { ...entry.record },
			output: entry.tail.slice(from - entry.tailStart),
			droppedChars: from - entry.readChars,
		};
		entry.readChars = entry.totalChars;
		return read;
	}

	/** Kill a running command's process tree. Returns false when no command with this id is running. */
	stop(id: string): boolean {
		const entry = this.entries.get(id);
		if (!entry || entry.record.status !== "running") return false;
		entry.controller.abort();
		return true;
	}

	/** Settles with the final snapshot once the command ended. */
	ended(id: string): Promise<BackgroundCommand> | undefined {
		return this.entries.get(id)?.ended;
	}

	/** Kill every running command and report nothing more, for example when the session is disposed. */
	dispose(): void {
		this.disposed = true;
		for (const entry of this.entries.values()) {
			if (entry.record.status === "running") entry.controller.abort();
		}
	}

	private async run(entry: Entry, run: BackgroundCommandRun): Promise<BackgroundCommand> {
		const signal = entry.controller.signal;
		let ending: Pick<BackgroundCommand, "status" | "exitCode" | "error">;
		try {
			const { exitCode } = await run((data) => this.append(entry, data), signal);
			ending = signal.aborted
				? { status: "stopped", exitCode: null }
				: exitCode === null
					? { status: "failed", exitCode: null, error: "Command terminated without an exit code" }
					: { status: "exited", exitCode };
		} catch (error) {
			ending = signal.aborted
				? { status: "stopped", exitCode: null }
				: { status: "failed", exitCode: null, error: error instanceof Error ? error.message : String(error) };
		}
		this.appendText(entry, entry.decoder.decode());
		Object.assign(entry.record, ending, { endedAt: Date.now() });
		this.flush(entry);
		const file = entry.file;
		if (file) await new Promise<void>((resolve) => file.end(resolve));
		return { ...entry.record };
	}

	private append(entry: Entry, data: Buffer): void {
		entry.file?.write(data);
		this.appendText(entry, entry.decoder.decode(data, { stream: true }));
	}

	private appendText(entry: Entry, text: string): void {
		if (text.length === 0) return;
		entry.totalChars += text.length;
		entry.tail += text;
		// Dropping the older half at once keeps appends linear instead of copying the buffer per chunk.
		if (entry.tail.length > MAX_BUFFERED_CHARS) {
			let cut = entry.tail.length - MAX_BUFFERED_CHARS / 2;
			if (isLowSurrogate(entry.tail.charCodeAt(cut))) cut++;
			entry.tail = entry.tail.slice(cut);
			entry.tailStart += cut;
		}
		entry.pending += text;
		entry.flushTimer ??= setTimeout(() => this.flush(entry), OUTPUT_EVENT_INTERVAL_MS);
	}

	private flush(entry: Entry): void {
		clearTimeout(entry.flushTimer);
		entry.flushTimer = undefined;
		if (entry.pending.length === 0) return;
		const chunk = entry.pending;
		entry.pending = "";
		if (!this.disposed) this.listener.onOutput(entry.record.id, chunk);
	}
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
