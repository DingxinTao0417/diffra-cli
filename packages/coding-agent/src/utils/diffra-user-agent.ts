import { formatUserAgent } from "@diffra-ai/ai";

/** diffra's `User-Agent` for its own network requests; the same detailed form diffra-ai sends to providers. */
export function getDiffraUserAgent(version: string): string {
	return formatUserAgent({ userAgent: "detailed", version });
}
