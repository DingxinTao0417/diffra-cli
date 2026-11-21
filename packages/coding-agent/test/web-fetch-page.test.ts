import { afterEach, describe, expect, it, vi } from "vitest";
import { rewriteGitHubBlobUrl, upgradeToHttps } from "../src/extensions/web-fetch/fetch-tool.ts";
import { htmlToText } from "../src/extensions/web-fetch/html-to-text.ts";
import { fetchPage, isPrivateHost, isSameSiteRedirect } from "../src/extensions/web-fetch/page-fetch.ts";
import { isPreapprovedUrl } from "../src/extensions/web-fetch/preapproved-hosts.ts";

describe("htmlToText", () => {
	it("keeps headings, paragraphs, lists, links, and code, and drops scripts, styles, and images", () => {
		const html = `<html><head><title>Guide &amp; Notes</title><style>p{color:red}</style></head>
<body><h1>Install</h1><p>Run <code>npm i</code> then read <a href="https://example.com/docs">the docs</a>.</p>
<script>alert(1)</script><img src="x.png"><ul><li>First</li><li>Second &lt;b&gt;</li></ul>
<pre>line 1
  line 2</pre></body></html>`;
		expect(htmlToText(html)).toBe(
			"# Guide & Notes\n\n# Install\n\nRun `npm i` then read [the docs](https://example.com/docs).\n\n- First\n- Second <b>\n\n```\nline 1\n  line 2\n```",
		);
	});

	it("decodes numeric entities and drops javascript links", () => {
		expect(htmlToText('<p>&#169; &#x4e2d; <a href="javascript:void(0)">click</a></p>')).toBe("© 中 click");
	});
});

describe("URL handling", () => {
	it("rewrites GitHub blob URLs to raw files", () => {
		expect(rewriteGitHubBlobUrl("https://github.com/o/r/blob/main/README.md")).toBe(
			"https://raw.githubusercontent.com/o/r/main/README.md",
		);
		expect(rewriteGitHubBlobUrl("https://github.com/o/r/issues/1")).toBe("https://github.com/o/r/issues/1");
	});

	it("upgrades public http URLs without a port to https", () => {
		expect(upgradeToHttps("http://example.com/a")).toBe("https://example.com/a");
		expect(upgradeToHttps("http://example.com:8080/a")).toBe("http://example.com:8080/a");
		expect(upgradeToHttps("http://localhost/a")).toBe("http://localhost/a");
		expect(upgradeToHttps("http://192.168.1.2/a")).toBe("http://192.168.1.2/a");
	});

	it("classifies private hosts", () => {
		for (const url of [
			"http://localhost",
			"http://intranet",
			"http://10.0.0.1",
			"http://[::1]",
			"http://a.local",
			"http://172.20.0.1",
		]) {
			expect(isPrivateHost(url)).toBe(true);
		}
		expect(isPrivateHost("http://example.com")).toBe(false);
		expect(isPrivateHost("http://172.32.0.1")).toBe(false);
	});

	it("follows redirects only within the same site", () => {
		expect(isSameSiteRedirect("https://example.com/a", "https://www.example.com/b")).toBe(true);
		expect(isSameSiteRedirect("https://example.com/a", "https://other.com/b")).toBe(false);
		expect(isSameSiteRedirect("https://example.com/a", "http://example.com/b")).toBe(false);
		expect(isSameSiteRedirect("https://example.com/a", "https://user:pw@example.com/b")).toBe(false);
	});

	it("recognizes preapproved documentation sites", () => {
		expect(isPreapprovedUrl("https://developer.mozilla.org/en-US/docs/Web")).toBe(true);
		expect(isPreapprovedUrl("https://vercel.com/docs/functions")).toBe(true);
		expect(isPreapprovedUrl("https://vercel.com/pricing")).toBe(false);
		expect(isPreapprovedUrl("http://developer.mozilla.org/")).toBe(false);
	});
});

describe("fetchPage", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const options = (signal = new AbortController().signal) => ({
		headers: {},
		signal,
		timeoutMs: 5000,
		maxBytes: 100,
		maxRedirects: 2,
	});

	it("follows same-site redirects and reports the final URL", async () => {
		const fetchMock = vi.fn(async (url: string) =>
			url === "https://example.com/a"
				? new Response(null, { status: 301, headers: { location: "/b" } })
				: new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await fetchPage("https://example.com/a", options());
		expect(result).toMatchObject({ kind: "response", status: 200, finalUrl: "https://example.com/b" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("returns a redirect to another site instead of following it", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response(null, { status: 302, headers: { location: "https://other.com/x" } }),
		);
		expect(await fetchPage("https://example.com/a", options())).toEqual({
			kind: "redirect",
			status: 302,
			originalUrl: "https://example.com/a",
			redirectUrl: "https://other.com/x",
		});
	});

	it("rejects bodies over the size limit", async () => {
		vi.stubGlobal("fetch", async () => new Response("x".repeat(200), { status: 200 }));
		await expect(fetchPage("https://example.com/a", options())).rejects.toThrow("100-byte limit");
	});

	it("stops after too many redirects", async () => {
		vi.stubGlobal("fetch", async () => new Response(null, { status: 302, headers: { location: "/again" } }));
		await expect(fetchPage("https://example.com/a", options())).rejects.toThrow("Too many redirects");
	});
});
