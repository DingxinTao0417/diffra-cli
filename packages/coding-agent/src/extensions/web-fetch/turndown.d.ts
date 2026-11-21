// Types for the part of turndown 7.2.4 that web_fetch uses; the package ships none.

type TurndownFilter = string | string[];

interface TurndownRule {
	filter: TurndownFilter;
	replacement(content: string): string;
}

declare module "turndown" {
	export default class TurndownService {
		turndown(html: string): string;
		remove(filter: TurndownFilter): this;
		addRule(key: string, rule: TurndownRule): this;
	}
}
