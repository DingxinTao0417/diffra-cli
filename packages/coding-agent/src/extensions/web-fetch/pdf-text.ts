/**
 * Text of a fetched PDF, read with the `pdftotext` program (poppler-utils or xpdf) when it is installed.
 * Without it the PDF is only saved; nothing else is needed.
 */

import { execFile } from "node:child_process";

/** What extraction gave: text, or why there is none. */
export type PdfText = { kind: "text"; text: string } | { kind: "none"; reason: string };

/** Output of one `pdftotext` run. */
export type PdftotextRun = (
	args: readonly string[],
	options: { timeoutMs: number; maxBuffer: number; signal: AbortSignal },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; overflowed: boolean }>;

export const MAX_PDF_TEXT_CHARS = 100_000;
const PDFTOTEXT_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

export const PDFTOTEXT_UNAVAILABLE =
	"pdftotext is not installed. Install poppler-utils to enable PDF text extraction (e.g. `apt-get install poppler-utils` or `brew install poppler`).";

/** Extract the text of the PDF at `path`. A cancelled signal rejects; every other failure is a reason. */
export async function extractPdfText(
	path: string,
	signal: AbortSignal,
	run: PdftotextRun = runPdftotext,
): Promise<PdfText> {
	const probe = await run(["-v"], { timeoutMs: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, signal });
	signal.throwIfAborted();
	// Only a program that cannot start is missing: xpdf's pdftotext (shipped with Git for Windows) exits 99 for -v.
	if (probe.code === null) return { kind: "none", reason: PDFTOTEXT_UNAVAILABLE };
	// `--` keeps a file name starting with "-" from being read as an option; "-" writes to stdout.
	const result = await run(["-layout", "--", path, "-"], {
		timeoutMs: PDFTOTEXT_TIMEOUT_MS,
		maxBuffer: MAX_PDF_TEXT_CHARS * 2,
		signal,
	});
	signal.throwIfAborted();
	if (result.timedOut) {
		return { kind: "none", reason: "pdftotext timed out after 30s. The PDF may be unusually large or complex." };
	}
	// Past the buffer limit, the text read so far is still a usable start of the document.
	if (result.overflowed && Buffer.byteLength(result.stdout) >= MAX_PDF_TEXT_CHARS) {
		return { kind: "text", text: truncated(result.stdout, "after reaching the PDF text buffer limit") };
	}
	if (result.code !== 0 || result.overflowed) {
		if (/password/i.test(result.stderr)) {
			return { kind: "none", reason: "PDF is password-protected. Please provide an unprotected version." };
		}
		if (/damaged|corrupt|invalid/i.test(result.stderr))
			return { kind: "none", reason: "PDF file is corrupted or invalid." };
		return { kind: "none", reason: `pdftotext failed: ${result.stderr.trim() || "(no stderr)"}` };
	}
	if (result.stdout.trim() === "") {
		return { kind: "none", reason: "pdftotext produced no text output. The PDF may contain only images." };
	}
	return {
		kind: "text",
		text: result.stdout.length > MAX_PDF_TEXT_CHARS ? truncated(result.stdout, "") : result.stdout,
	};
}

function truncated(text: string, reason: string): string {
	const cut = text.length > MAX_PDF_TEXT_CHARS;
	const why = cut ? `at ${MAX_PDF_TEXT_CHARS} characters` : reason;
	return `${cut ? text.slice(0, MAX_PDF_TEXT_CHARS) : text}\n\n... [text truncated ${why}.]`;
}

/** Run `pdftotext` without a shell. A missing program is exit code null, not an error. */
function runPdftotext(
	args: readonly string[],
	options: { timeoutMs: number; maxBuffer: number; signal: AbortSignal },
): ReturnType<PdftotextRun> {
	return new Promise((resolve, reject) => {
		execFile(
			"pdftotext",
			[...args],
			{ timeout: options.timeoutMs, maxBuffer: options.maxBuffer, signal: options.signal, windowsHide: true },
			(error, stdout, stderr) => {
				if (options.signal.aborted) {
					reject(options.signal.reason);
					return;
				}
				const failure = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
				resolve({
					code: failure ? (typeof failure.code === "number" ? failure.code : null) : 0,
					stdout,
					stderr,
					timedOut: failure?.killed === true && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
					overflowed: failure?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
				});
			},
		);
	});
}
