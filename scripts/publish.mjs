#!/usr/bin/env node

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { produceArtifactSet } from "./package-artifacts.mjs";
import { getPublicWorkspacePackages } from "./release-packages.mjs";
import { execNpmSync } from "./npm-command.mjs";

// --local publishes from a developer machine: npm provenance needs a CI identity, so it is left out.
// --skip leaves a package out, e.g. @diffra-ai/env, whose daemons only CI builds.
const { values: options } = parseArgs({
	options: {
		"dry-run": { type: "boolean", default: false },
		local: { type: "boolean", default: false },
		skip: { type: "string", multiple: true, default: [] },
	},
});
const dryRun = options["dry-run"];
const skipped = new Set(options.skip);

function isPublished(name, version) {
	try {
		const output = execNpmSync(["view", `${name}@${version}`, "version", "--json"], {
			encoding: "utf8",
			stdio: ["inherit", "pipe", "pipe"],
		});
		if (!output.trim()) throw new Error(`npm returned no version for ${name}@${version}`);
		return true;
	} catch (error) {
		const output = error && typeof error === "object"
			? ["stdout", "stderr"].map((key) => key in error ? String(error[key] ?? "") : "").filter(Boolean).join("\n")
			: "";
		if (output.includes("E404") || output.includes("404 Not Found")) return false;
		throw new Error(`Failed to query ${name}@${version}${output ? `\n${output}` : ""}`, { cause: error });
	}
}

const repoRoot = process.cwd();
const packages = getPublicWorkspacePackages();
for (const name of skipped) {
	if (!packages.some((pkg) => pkg.name === name)) throw new Error(`--skip names no public package: ${name}`);
}
const packageByName = new Map(packages.map((pkg) => [pkg.name, pkg]));
const versions = [...new Set(packages.map((pkg) => pkg.version))];
if (versions.length !== 1) throw new Error(`Publish packages are not lockstep versioned: ${versions.join(", ")}`);
for (const pkg of packages) {
	if (!existsSync(join(pkg.directory, "dist"))) {
		throw new Error(`${pkg.directory}/dist does not exist. Run npm run build before publishing.`);
	}
}

console.log(`Publishing diffra packages at ${versions[0]}${dryRun ? " (dry run)" : ""}\n`);
const artifactSet = produceArtifactSet({ build: false, repoRoot });
try {
	const packageStates = artifactSet.packages.map((pkg) => ({ ...pkg, published: isPublished(pkg.name, pkg.version) }));
	for (const pkg of packageStates) {
		console.log(`${pkg.name}@${pkg.version} ${pkg.published ? "is already published" : "is ready to publish"}: ${pkg.tarballPath}`);
	}
	console.log(dryRun ? `\nDry-running tarball publication${options.local ? "" : " with provenance"}.\n` : "\nAll packages packed; starting publication.\n");
	for (const pkg of packageStates) {
		if (skipped.has(pkg.name)) {
			console.log(`Skipping ${pkg.name}@${pkg.version}: --skip\n`);
			continue;
		}
		if (pkg.published) {
			console.log(`Skipping ${pkg.name}@${pkg.version}: already published\n`);
			continue;
		}
		const args = ["publish", pkg.tarballPath, "--access", "public", "--ignore-scripts"];
		if (!options.local) args.push("--provenance");
		if (dryRun) args.push("--dry-run");
		execNpmSync(args, {
			cwd: packageByName.get(pkg.name).directory,
			stdio: "inherit",
		});
		console.log();
	}
} finally {
	rmSync(artifactSet.artifactDirectory, { force: true, recursive: true });
}
