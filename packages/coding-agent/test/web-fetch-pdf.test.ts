import { describe, expect, it } from "vitest";
import {
	extractPdfText,
	MAX_PDF_TEXT_CHARS,
	PDFTOTEXT_UNAVAILABLE,
	type PdftotextRun,
} from "../src/extensions/web-fetch/pdf-text.ts";

type Output = Awaited<ReturnType<PdftotextRun>>;

/** A pdftotext stand-in: `-v` answers with `probe`, the extraction with `output`. */
function runner(output: Partial<Output>, probe: Partial<Output> = { code: 0 }): PdftotextRun & { calls: string[][] } {
	const calls: string[][] = [];
	const done = (part: Partial<Output>): Output => ({
		code: 0,
		stdout: "",
		stderr: "",
		timedOut: false,
		overflowed: false,
		...part,
	});
	const run = async (args: readonly string[]) => {
		calls.push([...args]);
		return done(args[0] === "-v" ? probe : output);
	};
	return Object.assign(run, { calls });
}

const signal = new AbortController().signal;

describe("PDF text", () => {
	it("runs pdftotext with layout and returns its text", async () => {
		const run = runner({ stdout: "Hello from a PDF\n" });
		expect(await extractPdfText("-odd.pdf", signal, run)).toEqual({ kind: "text", text: "Hello from a PDF\n" });
		expect(run.calls).toEqual([["-v"], ["-layout", "--", "-odd.pdf", "-"]]);
	});

	it("accepts a pdftotext whose version flag exits non-zero, as xpdf's does", async () => {
		const run = runner({ stdout: "text" }, { code: 99 });
		expect(await extractPdfText("a.pdf", signal, run)).toEqual({ kind: "text", text: "text" });
	});

	it("says how to install pdftotext when it is missing", async () => {
		const run = runner({}, { code: null });
		expect(await extractPdfText("a.pdf", signal, run)).toEqual({ kind: "none", reason: PDFTOTEXT_UNAVAILABLE });
		expect(run.calls).toEqual([["-v"]]);
	});

	it("explains failures: password, corrupt file, no text, timeout, other errors", async () => {
		const reason = async (output: Partial<Output>) => {
			const result = await extractPdfText("a.pdf", signal, runner(output));
			return result.kind === "none" ? result.reason : result.text;
		};
		expect(await reason({ code: 1, stderr: "Incorrect password" })).toBe(
			"PDF is password-protected. Please provide an unprotected version.",
		);
		expect(await reason({ code: 1, stderr: "Syntax Error: Couldn't find trailer dictionary (damaged file)" })).toBe(
			"PDF file is corrupted or invalid.",
		);
		expect(await reason({ stdout: " \n\f" })).toBe(
			"pdftotext produced no text output. The PDF may contain only images.",
		);
		expect(await reason({ code: null, timedOut: true })).toBe(
			"pdftotext timed out after 30s. The PDF may be unusually large or complex.",
		);
		expect(await reason({ code: 99, stderr: "" })).toBe("pdftotext failed: (no stderr)");
	});

	it("cuts long text at 100,000 characters, also when the output overflowed", async () => {
		const long = "x".repeat(MAX_PDF_TEXT_CHARS + 10);
		const cut = await extractPdfText("a.pdf", signal, runner({ stdout: long }));
		expect(cut).toEqual({
			kind: "text",
			text: `${"x".repeat(MAX_PDF_TEXT_CHARS)}\n\n... [text truncated at ${MAX_PDF_TEXT_CHARS} characters.]`,
		});
		const overflow = await extractPdfText("a.pdf", signal, runner({ code: null, overflowed: true, stdout: long }));
		expect(overflow).toEqual(cut);
	});

	it("rejects when cancelled", async () => {
		const controller = new AbortController();
		const run: PdftotextRun = async () => {
			controller.abort(new Error("cancelled"));
			return { code: 0, stdout: "", stderr: "", timedOut: false, overflowed: false };
		};
		await expect(extractPdfText("a.pdf", controller.signal, run)).rejects.toThrow("cancelled");
	});
});
