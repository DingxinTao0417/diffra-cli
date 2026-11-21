/**
 * The HTTP request behind `web_fetch`: a bounded GET that follows redirects only within the same
 * site, so a fetch never silently lands on a host the model did not name.
 */

/** A fetched response, or a redirect to another site that was not followed. */
export type PageFetchResult =
	| {
			kind: "response";
			status: number;
			statusText: string;
			contentType: string;
			body: Buffer;
			/** URL after the redirects that were followed. */
			finalUrl: string;
	  }
	| { kind: "redirect"; status: number; originalUrl: string; redirectUrl: string };

export interface PageFetchOptions {
	headers: Record<string, string>;
	signal: AbortSignal;
	/** Budget for the whole transfer, headers and body. */
	timeoutMs: number;
	maxBytes: number;
	maxRedirects: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** GET `url`, following same-site redirects; a redirect elsewhere is returned instead of followed. */
export async function fetchPage(url: string, options: PageFetchOptions): Promise<PageFetchResult> {
	const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
	let currentUrl = url;
	for (let redirects = 0; ; redirects++) {
		const response = await fetch(currentUrl, { headers: options.headers, redirect: "manual", signal });
		const location = response.headers.get("location");
		if (REDIRECT_STATUSES.has(response.status) && location) {
			await response.body?.cancel();
			const redirectUrl = new URL(location, currentUrl).toString();
			if (!isSameSiteRedirect(currentUrl, redirectUrl)) {
				return { kind: "redirect", status: response.status, originalUrl: url, redirectUrl };
			}
			if (redirects >= options.maxRedirects)
				throw new Error(`Too many redirects (more than ${options.maxRedirects})`);
			currentUrl = redirectUrl;
			continue;
		}
		return {
			kind: "response",
			status: response.status,
			statusText: response.statusText,
			contentType: response.headers.get("content-type") ?? "",
			body: await readLimited(response, options.maxBytes),
			finalUrl: currentUrl,
		};
	}
}

async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
	const declared = Number(response.headers.get("content-length"));
	if (declared > maxBytes) {
		await response.body?.cancel();
		throw new Error(`Response is larger than the ${maxBytes}-byte limit (${declared} bytes)`);
	}
	if (!response.body) return Buffer.alloc(0);
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of response.body) {
		total += chunk.byteLength;
		// Leaving the loop by throwing cancels the stream.
		if (total > maxBytes) throw new Error(`Response is larger than the ${maxBytes}-byte limit`);
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

/**
 * Whether a redirect stays on the same host (a leading `www.` may be added or removed), scheme, and
 * port, without credentials.
 */
export function isSameSiteRedirect(originalUrl: string, redirectUrl: string): boolean {
	const original = new URL(originalUrl);
	const redirect = new URL(redirectUrl);
	if (redirect.protocol !== original.protocol || redirect.port !== original.port) return false;
	if (redirect.username || redirect.password) return false;
	const withoutWww = (hostname: string) => hostname.replace(/^www\./, "");
	return withoutWww(original.hostname) === withoutWww(redirect.hostname);
}

const INTERNAL_HOST_SUFFIXES = [".local", ".internal", ".lan", ".home.arpa"];
const PRIVATE_IPV4 = [
	/^10\./,
	/^127\./,
	/^0\./,
	/^169\.254\./,
	/^192\.168\./,
	/^172\.(1[6-9]|2\d|3[01])\./,
	/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/**
 * Whether a URL names a host that is never public: localhost, single-label and internal names, and
 * private or loopback IP addresses. Such hosts are fetched over plain HTTP as given.
 */
export function isPrivateHost(url: string): boolean {
	const hostname = new URL(url).hostname.toLowerCase();
	if (hostname.startsWith("[")) {
		const address = hostname.slice(1, -1);
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
		if (mapped) return PRIVATE_IPV4.some((range) => range.test(mapped));
		return address === "::1" || address === "::" || /^f[cd]/.test(address) || /^fe[89ab]/.test(address);
	}
	return (
		hostname === "localhost" ||
		hostname.endsWith(".localhost") ||
		hostname === "host.docker.internal" ||
		!hostname.includes(".") ||
		INTERNAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
		PRIVATE_IPV4.some((range) => range.test(hostname))
	);
}

const CONNECTION_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EPROTO",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/**
 * Whether a fetch failed before any HTTP response, such as a refused connection or a TLS failure.
 * Node reports these as a `TypeError` whose `cause` carries the code (a trust boundary: Node errors).
 */
export function isConnectionError(error: unknown): boolean {
	const cause = error instanceof Error ? error.cause : undefined;
	if (!cause || typeof cause !== "object" || !("code" in cause)) return false;
	const code = String(cause.code);
	return CONNECTION_ERROR_CODES.has(code) || code.startsWith("ERR_TLS") || code.includes("CERT");
}
