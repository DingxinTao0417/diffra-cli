/**
 * A JSON-RPC connection to a language server: `Content-Length` framed messages over a byte stream,
 * requests with timeouts, notifications, and answers to the few requests servers send to clients.
 */

import type { Readable, Writable } from "node:stream";

/** A JSON-RPC message as it arrives. Server input is untrusted, so every field is optional. */
type IncomingMessage = {
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code?: number; message?: string };
};

/** How the connection answers a request from the server; undefined answers `null`. */
export type ServerRequestHandler = (method: string, params: unknown) => unknown;

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

/** An error the server returned for a request. */
export class LspResponseError extends Error {
	readonly code: number | undefined;

	constructor(message: string, code: number | undefined) {
		super(message);
		this.code = code;
	}
}

const HEADER_END = "\r\n\r\n";
/** A server sending more than this without a frame end is broken; drop the buffer rather than grow it. */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** One connection; `close()` rejects what is still pending. */
export class LspConnection {
	private readonly output: Writable;
	private readonly pending = new Map<number, Pending>();
	private readonly notificationHandlers = new Map<string, (params: unknown) => void>();
	private readonly onServerRequest: ServerRequestHandler;
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private closed = false;

	constructor(input: Readable, output: Writable, onServerRequest: ServerRequestHandler) {
		this.output = output;
		this.onServerRequest = onServerRequest;
		input.on("data", (chunk: Buffer) => this.receive(chunk));
		input.on("close", () => this.close(new Error("The language server closed the connection.")));
	}

	/** Send a request and wait at most `timeoutMs` for its result. */
	request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("The language server is not running."));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out after ${timeoutMs} ms.`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
	}

	onNotification(method: string, handler: (params: unknown) => void): void {
		this.notificationHandlers.set(method, handler);
	}

	close(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(reason);
		}
		this.pending.clear();
	}

	private send(message: object): void {
		const body = Buffer.from(JSON.stringify(message), "utf-8");
		this.output.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}${HEADER_END}`, "ascii"), body]));
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (true) {
			const headerEnd = this.buffer.indexOf(HEADER_END);
			if (headerEnd < 0) break;
			const length = /Content-Length:\s*(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString("ascii"))?.[1];
			const start = headerEnd + HEADER_END.length;
			if (length === undefined) {
				this.buffer = this.buffer.subarray(start);
				continue;
			}
			const end = start + Number(length);
			if (this.buffer.length < end) break;
			const body = this.buffer.subarray(start, end).toString("utf-8");
			this.buffer = this.buffer.subarray(end);
			this.dispatch(body);
		}
		if (this.buffer.length > MAX_BUFFER_BYTES) this.buffer = Buffer.alloc(0);
	}

	private dispatch(body: string): void {
		let message: IncomingMessage;
		try {
			message = JSON.parse(body) as IncomingMessage;
		} catch {
			// A malformed frame from the server: nothing to answer, skip it.
			return;
		}
		if (message.method !== undefined && message.id !== undefined && message.id !== null) {
			this.send({
				jsonrpc: "2.0",
				id: message.id,
				result: this.onServerRequest(message.method, message.params) ?? null,
			});
			return;
		}
		if (message.method !== undefined) {
			this.notificationHandlers.get(message.method)?.(message.params);
			return;
		}
		if (typeof message.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.error) {
			pending.reject(new LspResponseError(message.error.message ?? "Request failed", message.error.code));
		} else {
			pending.resolve(message.result ?? null);
		}
	}
}
