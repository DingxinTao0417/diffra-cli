import { type SpawnSyncReturns, spawnSync } from "child_process";
import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { arch, platform } from "os";
import { join } from "path";
import { getBinDir } from "../config.ts";
import { fetchWithRetry } from "./management-http.ts";

const TOOLS_DIR = getBinDir();
const DOWNLOAD_TIMEOUT_MS = 120_000;

function isOfflineModeEnabled(): boolean {
	const value = process.env.DIFFRA_OFFLINE;
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

type ReleaseTarget =
	| "x86_64-apple-darwin.tar.gz"
	| "aarch64-apple-darwin.tar.gz"
	| "x86_64-unknown-linux-musl.tar.gz"
	| "aarch64-unknown-linux-musl.tar.gz"
	| "x86_64-pc-windows-msvc.zip"
	| "aarch64-pc-windows-msvc.zip";

interface ToolConfig {
	name: string;
	repo: string; // GitHub repo (e.g., "sharkdp/fd")
	binaryName: string; // Name of the binary inside the archive
	systemBinaryNames?: string[]; // Alternative system command names to try before downloading
	tagPrefix: string; // Prefix for tags (e.g., "v" for v1.0.0, "" for 1.0.0)
	// Pinned so a replaced release asset cannot be installed. To bump, take the new
	// hashes from the release asset digests: gh api repos/<repo>/releases/tags/<tag>
	version: string;
	sha256: Record<ReleaseTarget, string>;
	getAssetName: (version: string, target: ReleaseTarget) => string;
}

// Map Node's platform/arch to the release target suffix shared by fd and ripgrep.
// Only x64 and arm64 are mapped. Other architectures (e.g. ARM32 `arm`, `ia32`)
// must not fall back to x86-64 binaries (#11209).
function getReleaseTarget(plat: string, architecture: string): ReleaseTarget | undefined {
	const archStr = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
	if (!archStr) return undefined;
	if (plat === "darwin") return `${archStr}-apple-darwin.tar.gz`;
	if (plat === "linux") return `${archStr}-unknown-linux-musl.tar.gz`;
	if (plat === "win32") return `${archStr}-pc-windows-msvc.zip`;
	return undefined;
}

const TOOLS: Record<string, ToolConfig> = {
	fd: {
		name: "fd",
		repo: "sharkdp/fd",
		binaryName: "fd",
		systemBinaryNames: ["fd", "fdfind"],
		tagPrefix: "v",
		version: "10.5.2",
		sha256: {
			"x86_64-apple-darwin.tar.gz": "0f02e6000a8c896cd254cf4dccc7da1e604e77a32c6783609eed5e4cb07785e3",
			"aarch64-apple-darwin.tar.gz": "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162",
			"x86_64-unknown-linux-musl.tar.gz": "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694",
			"aarch64-unknown-linux-musl.tar.gz": "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a",
			"x86_64-pc-windows-msvc.zip": "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6",
			"aarch64-pc-windows-msvc.zip": "0ee570ad513e6e1909642dbd79bf7177cf3457652e912c27726582c0f49df86e",
		},
		getAssetName: (version, target) => `fd-v${version}-${target}`,
	},
	rg: {
		name: "ripgrep",
		repo: "BurntSushi/ripgrep",
		binaryName: "rg",
		tagPrefix: "",
		version: "15.2.0",
		sha256: {
			"x86_64-apple-darwin.tar.gz": "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1",
			"aarch64-apple-darwin.tar.gz": "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
			"x86_64-unknown-linux-musl.tar.gz": "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
			"aarch64-unknown-linux-musl.tar.gz": "800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915",
			"x86_64-pc-windows-msvc.zip": "71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5",
			"aarch64-pc-windows-msvc.zip": "e4abca10c3a64ebea742667dd7009449d49403db5460dd6873e389fa2945360f",
		},
		getAssetName: (version, target) => `ripgrep-${version}-${target}`,
	},
};

// Check if a command exists in PATH by trying to run it
function commandExists(cmd: string): boolean {
	try {
		const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
		// Check for ENOENT error (command not found)
		return result.error === undefined || result.error === null;
	} catch {
		return false;
	}
}

// Get the path to a tool (system-wide or in our tools dir)
export function getToolPath(tool: "fd" | "rg"): string | null {
	const config = TOOLS[tool];
	if (!config) return null;

	// Check our tools directory first
	const localPath = join(TOOLS_DIR, config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (existsSync(localPath)) {
		return localPath;
	}

	// Check system PATH - if found, just return the command name (it's in PATH)
	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		if (commandExists(systemBinaryName)) {
			return systemBinaryName;
		}
	}

	return null;
}

// Download a release archive into memory and check it against its pinned SHA-256.
// The archives are a few MB; holding them in memory keeps a mismatching file off disk.
async function downloadVerifiedArchive(url: string, assetName: string, expectedSha256: string): Promise<Buffer> {
	const response = await fetchWithRetry(url, undefined, { timeoutMs: DOWNLOAD_TIMEOUT_MS });

	if (!response.ok) {
		throw new Error(`Download failed with HTTP ${response.status}: ${url}`);
	}

	const archive = Buffer.from(await response.arrayBuffer());
	const actualSha256 = createHash("sha256").update(archive).digest("hex");
	if (actualSha256 !== expectedSha256) {
		throw new Error(`Checksum mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`);
	}
	return archive;
}

function findBinaryRecursively(rootDir: string, binaryFileName: string): string | null {
	const stack: string[] = [rootDir];

	while (stack.length > 0) {
		const currentDir = stack.pop();
		if (!currentDir) continue;

		const entries = readdirSync(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(currentDir, entry.name);
			if (entry.isFile() && entry.name === binaryFileName) {
				return fullPath;
			}
			if (entry.isDirectory()) {
				stack.push(fullPath);
			}
		}
	}

	return null;
}

function formatSpawnFailure(result: SpawnSyncReturns<Buffer>): string {
	if (result.error?.message) {
		return result.error.message;
	}
	const stderr = result.stderr?.toString().trim();
	if (stderr) {
		return stderr;
	}
	const stdout = result.stdout?.toString().trim();
	if (stdout) {
		return stdout;
	}
	return `exit status ${result.status ?? "unknown"}`;
}

function runExtractionCommand(command: string, args: string[]): string | null {
	const result = spawnSync(command, args, { stdio: "pipe" });
	if (!result.error && result.status === 0) {
		return null;
	}
	return `${command}: ${formatSpawnFailure(result)}`;
}

function extractTarGzArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failure = runExtractionCommand("tar", ["xzf", archivePath, "-C", extractDir]);
	if (failure) {
		throw new Error(`Failed to extract ${assetName}: ${failure}`);
	}
}

function getWindowsTarCommand(): string {
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		const systemTar = join(systemRoot, "System32", "tar.exe");
		if (existsSync(systemTar)) {
			return systemTar;
		}
	}
	return "tar.exe";
}

function extractZipArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failures: string[] = [];

	if (platform() === "win32") {
		// Windows ships bsdtar as tar.exe, which supports zip files. Prefer the
		// System32 binary over Git Bash's GNU tar, which does not handle zip archives.
		const tarFailure = runExtractionCommand(getWindowsTarCommand(), ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);

		const script =
			"& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
		const powershellFailure = runExtractionCommand("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			script,
			archivePath,
			extractDir,
		]);
		if (!powershellFailure) return;
		failures.push(powershellFailure);
	} else {
		const unzipFailure = runExtractionCommand("unzip", ["-q", archivePath, "-d", extractDir]);
		if (!unzipFailure) return;
		failures.push(unzipFailure);

		const tarFailure = runExtractionCommand("tar", ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);
	}

	throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

// Download and install a tool
async function downloadTool(tool: "fd" | "rg"): Promise<string> {
	const config = TOOLS[tool];
	if (!config) throw new Error(`Unknown tool: ${tool}`);

	const plat = platform();
	const architecture = arch();
	const target = getReleaseTarget(plat, architecture);
	if (!target) {
		throw new Error(`Unsupported platform: ${plat}/${architecture}`);
	}

	const assetName = config.getAssetName(config.version, target);
	const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${config.version}/${assetName}`;
	const archive = await downloadVerifiedArchive(downloadUrl, assetName, config.sha256[target]);

	// Create tools directory
	mkdirSync(TOOLS_DIR, { recursive: true });

	const archivePath = join(TOOLS_DIR, assetName);
	const binaryExt = plat === "win32" ? ".exe" : "";
	const binaryPath = join(TOOLS_DIR, config.binaryName + binaryExt);

	writeFileSync(archivePath, archive);

	// Extract into a unique temp directory. fd and rg downloads can run concurrently
	// during startup, so sharing a fixed directory causes races.
	const extractDir = join(
		TOOLS_DIR,
		`extract_tmp_${config.binaryName}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
	);
	mkdirSync(extractDir, { recursive: true });

	try {
		if (assetName.endsWith(".tar.gz")) {
			extractTarGzArchive(archivePath, extractDir, assetName);
		} else if (assetName.endsWith(".zip")) {
			extractZipArchive(archivePath, extractDir, assetName);
		} else {
			throw new Error(`Unsupported archive format: ${assetName}`);
		}

		// Find the binary in extracted files. Some archives contain files directly
		// at root, others nest under a versioned subdirectory.
		const binaryFileName = config.binaryName + binaryExt;
		const extractedDir = join(extractDir, assetName.replace(/\.(tar\.gz|zip)$/, ""));
		const extractedBinaryCandidates = [join(extractedDir, binaryFileName), join(extractDir, binaryFileName)];
		let extractedBinary = extractedBinaryCandidates.find((candidate) => existsSync(candidate));

		if (!extractedBinary) {
			extractedBinary = findBinaryRecursively(extractDir, binaryFileName) ?? undefined;
		}

		if (extractedBinary) {
			renameSync(extractedBinary, binaryPath);
		} else {
			throw new Error(`Binary not found in archive: expected ${binaryFileName} under ${extractDir}`);
		}

		// Make executable (Unix only)
		if (plat !== "win32") {
			chmodSync(binaryPath, 0o755);
		}
	} finally {
		// Cleanup
		rmSync(archivePath, { force: true });
		rmSync(extractDir, { recursive: true, force: true });
	}

	return binaryPath;
}

type SandboxHelperTarget = "x86_64-pc-windows-msvc" | "aarch64-pc-windows-msvc";

// diffra-sandbox.exe comes from diffra's own releases, tagged `sandbox-v<version>` by the build-sandbox-helper
// workflow. Pinned like fd and ripgrep: after a helper release, copy the hashes from the workflow's SHA256SUMS.
// Until a target has a hash, it has no download and only DIFFRA_SANDBOX_HELPER can supply the helper.
const SANDBOX_HELPER = {
	repo: "DingxinTao0417/diffra-cli",
	version: "0.1.0",
	sha256: {} as Partial<Record<SandboxHelperTarget, string>>,
};

/**
 * Path of the Windows sandbox helper: `DIFFRA_SANDBOX_HELPER` when set, otherwise the pinned release in the
 * bin folder, downloaded on first use. Rejects when no helper can be found or downloaded.
 */
export async function ensureSandboxHelper(): Promise<string> {
	const override = process.env.DIFFRA_SANDBOX_HELPER;
	if (override) return override;
	const binaryPath = join(TOOLS_DIR, `diffra-sandbox-${SANDBOX_HELPER.version}.exe`);
	if (existsSync(binaryPath)) return binaryPath;

	const target =
		arch() === "arm64" ? "aarch64-pc-windows-msvc" : arch() === "x64" ? "x86_64-pc-windows-msvc" : undefined;
	const sha256 = target ? SANDBOX_HELPER.sha256[target] : undefined;
	if (!target || !sha256) {
		throw new Error(
			`No diffra-sandbox ${SANDBOX_HELPER.version} download exists for Windows ${arch()}. Build native/windows-sandbox and set DIFFRA_SANDBOX_HELPER to the built diffra-sandbox.exe.`,
		);
	}
	if (isOfflineModeEnabled()) {
		throw new Error("diffra-sandbox.exe is not installed and offline mode is enabled, so it cannot be downloaded.");
	}

	const assetName = `diffra-sandbox-${SANDBOX_HELPER.version}-${target}.zip`;
	const url = `https://github.com/${SANDBOX_HELPER.repo}/releases/download/sandbox-v${SANDBOX_HELPER.version}/${assetName}`;
	const archive = await downloadVerifiedArchive(url, assetName, sha256);
	mkdirSync(TOOLS_DIR, { recursive: true });
	const extractDir = join(TOOLS_DIR, `extract_tmp_diffra-sandbox_${process.pid}_${Date.now()}`);
	const archivePath = join(TOOLS_DIR, assetName);
	mkdirSync(extractDir, { recursive: true });
	writeFileSync(archivePath, archive);
	try {
		extractZipArchive(archivePath, extractDir, assetName);
		const extracted = findBinaryRecursively(extractDir, "diffra-sandbox.exe");
		if (!extracted) throw new Error(`diffra-sandbox.exe not found in ${assetName}`);
		renameSync(extracted, binaryPath);
	} finally {
		rmSync(archivePath, { force: true });
		rmSync(extractDir, { recursive: true, force: true });
	}
	return binaryPath;
}

// Termux package names for tools
const TERMUX_PACKAGES: Record<string, string> = {
	fd: "fd",
	rg: "ripgrep",
};

export interface ToolStatus {
	type: "info" | "warning";
	message: string;
}

/**
 * Ensure a tool is available, downloading if necessary.
 * Reports progress through `onStatus`; status messages are otherwise silent.
 * Returns the tool path, or undefined if unavailable.
 */
export async function ensureTool(
	tool: "fd" | "rg",
	onStatus?: (status: ToolStatus) => void,
): Promise<string | undefined> {
	const existingPath = getToolPath(tool);
	if (existingPath) {
		return existingPath;
	}

	const config = TOOLS[tool];
	if (!config) return undefined;

	if (isOfflineModeEnabled()) {
		onStatus?.({ type: "warning", message: `${config.name} not found. Offline mode enabled, skipping download.` });
		return undefined;
	}

	// On Android/Termux, Linux binaries don't work due to Bionic libc incompatibility.
	// Users must install via pkg.
	if (platform() === "android") {
		const pkgName = TERMUX_PACKAGES[tool] ?? tool;
		onStatus?.({ type: "warning", message: `${config.name} not found. Install with: pkg install ${pkgName}` });
		return undefined;
	}

	// Prebuilt downloads only exist for the targets mapped in getReleaseTarget.
	if (!getReleaseTarget(platform(), arch())) {
		onStatus?.({
			type: "warning",
			message: `${config.name} not found. Automatic download is not supported on ${platform()}/${arch()}. Install ${config.name} with your system package manager.`,
		});
		return undefined;
	}

	// Tool not found - download it
	onStatus?.({ type: "info", message: `${config.name} not found. Downloading...` });

	try {
		const path = await downloadTool(tool);
		onStatus?.({ type: "info", message: `${config.name} installed to ${path}` });
		return path;
	} catch (e) {
		// Include the error cause chain: fetch failures surface as a bare
		// "fetch failed" TypeError with the actionable detail (DNS, TLS,
		// timeout) hidden in the cause. Depth-capped to guard against
		// circular cause chains.
		const messages: string[] = [];
		for (
			let current: unknown = e, depth = 0;
			current instanceof Error && depth < 5;
			current = current.cause, depth++
		) {
			if (!messages.includes(current.message)) messages.push(current.message);
		}
		onStatus?.({
			type: "warning",
			message: `Failed to download ${config.name}: ${messages.length > 0 ? messages.join(": ") : String(e)}`,
		});
		return undefined;
	}
}
