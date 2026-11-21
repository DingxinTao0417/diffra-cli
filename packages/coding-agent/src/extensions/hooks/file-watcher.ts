/**
 * File watching for `FileChanged` hooks: files named in matchers (resolved against the working
 * directory) and the absolute files or directories that SessionStart and FileChanged hooks return as
 * `watchPaths`. A change is reported once writes settle, as `add`, `change`, or `unlink`.
 */

import { existsSync, type FSWatcher, statSync, watch } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export type FileChangeKind = "add" | "change" | "unlink";

/** Writes to a file within this many milliseconds are reported once. */
const SETTLE_MS = 200;
const IGNORED_SEGMENTS = new Set([".git", "node_modules"]);

/** Watches files and directories and reports file changes. */
export class FileChangeWatcher {
	private readonly onChange: (filePath: string, kind: FileChangeKind) => void;
	private staticWatchers: FSWatcher[] = [];
	private dynamicWatchers: FSWatcher[] = [];
	private readonly known = new Set<string>();
	private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(onChange: (filePath: string, kind: FileChangeKind) => void) {
		this.onChange = onChange;
	}

	/** Watch the files named by FileChanged matchers. */
	setStaticFiles(files: readonly string[]): void {
		for (const watcher of this.staticWatchers) watcher.close();
		this.staticWatchers = files.flatMap((file) => this.watchFile(file));
	}

	/** Replace the paths hooks asked to watch; directories are watched recursively. */
	setDynamicPaths(paths: readonly string[]): void {
		for (const watcher of this.dynamicWatchers) watcher.close();
		this.dynamicWatchers = paths.flatMap((path) =>
			existsSync(path) && statSync(path).isDirectory() ? this.watchDirectory(path) : this.watchFile(path),
		);
	}

	close(): void {
		for (const watcher of [...this.staticWatchers, ...this.dynamicWatchers]) watcher.close();
		this.staticWatchers = [];
		this.dynamicWatchers = [];
		for (const timer of this.pending.values()) clearTimeout(timer);
		this.pending.clear();
	}

	private watchFile(file: string): FSWatcher[] {
		const dir = dirname(file);
		if (!existsSync(dir)) return [];
		if (existsSync(file)) this.known.add(file);
		const name = basename(file);
		return this.tryWatch(dir, false, (changed) => {
			if (changed === name) this.schedule(file);
		});
	}

	private watchDirectory(dir: string): FSWatcher[] {
		return this.tryWatch(dir, true, (changed) => {
			if (changed.split(/[\\/]/).some((segment) => IGNORED_SEGMENTS.has(segment))) return;
			const file = join(dir, changed);
			if (existsSync(file) && statSync(file).isDirectory()) return;
			this.schedule(file);
		});
	}

	private tryWatch(path: string, recursive: boolean, listener: (changed: string) => void): FSWatcher[] {
		try {
			const watcher = watch(path, { recursive, persistent: false }, (_type, changed) => {
				if (changed) listener(changed.toString());
			});
			watcher.on("error", () => watcher.close());
			return [watcher];
		} catch {
			return [];
		}
	}

	/** Report a file after its writes settle; the kind comes from whether it exists then. */
	private schedule(file: string): void {
		clearTimeout(this.pending.get(file));
		this.pending.set(
			file,
			setTimeout(() => {
				this.pending.delete(file);
				const exists = existsSync(file);
				const kind: FileChangeKind = !exists ? "unlink" : this.known.has(file) ? "change" : "add";
				if (exists) this.known.add(file);
				else if (!this.known.delete(file)) return;
				this.onChange(file, kind);
			}, SETTLE_MS),
		);
	}
}

/**
 * Files a FileChanged matcher names: `|`-separated bare file names, resolved against `cwd`. Patterns,
 * paths, `*`, and empty matchers name no file.
 */
export function matcherFiles(matcher: string | undefined, cwd: string): string[] {
	if (!matcher) return [];
	return matcher
		.split("|")
		.map((entry) => entry.trim())
		.filter(
			(entry) =>
				entry && entry !== "." && entry !== ".." && !/[\\/^$|?*+()[\]{}]/.test(entry) && !entry.includes(sep),
		)
		.map((entry) => resolve(cwd, entry))
		.filter((file) => !existsSync(file) || !statSync(file).isDirectory());
}
