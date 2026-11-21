<p align="center">
  <a href="https://www.npmjs.com/package/@diffra-ai/cli"><img alt="npm" src="https://img.shields.io/npm/v/@diffra-ai/cli?style=flat-square" /></a>
</p>

# Diffra

Diffra is a minimal, extensible agent harness that you can make your own.

Diffra is based on [pi](https://github.com/earendil-works/pi) (MIT).

Adapt Diffra to your workflows, not the other way around. Customize Diffra with [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), and [themes](packages/coding-agent/docs/themes.md). Bundle them as [Diffra packages](packages/coding-agent/docs/packages.md) and share via npm or git.

Diffra ships with powerful defaults but skips features like sub-agents and plan mode. Ask Diffra to build what you want, or install a package that does it your way.

Use Diffra [interactively](packages/coding-agent/docs/usage.md), automate it in [print or JSON mode](packages/coding-agent/docs/cli.md), control it over [RPC](packages/coding-agent/docs/rpc.md), or build apps with the [Diffra TypeScript SDK](packages/coding-agent/docs/sdk.md).

## Getting started

Install the command-line interface with npm:

```bash
npm install -g --ignore-scripts @diffra-ai/cli
```

Diffra requires Node.js 22.19 or newer. Diffra does not require dependency lifecycle scripts for a normal npm installation. Update it later with `diffra update`.

Start Diffra in the directory where you want it to work:

```bash
cd /path/to/project
diffra
```

For a built-in AI provider, run `/login` inside Diffra to connect a subscription or API key. Then give Diffra a task.

See the [documentation](packages/coding-agent/docs/index.md) for full setup and usage instructions.

## Run with Nix

Nix builds Diffra from source. Supports ARM64 and x86-64 on Linux and macOS. Use `nix build .` or `nix run .` to build or run your checkout.

Nix builds are offline, so the bundled model data comes from a pi.dev model catalog revision pinned in `nix/model-catalog.json`. At runtime, Diffra still overlays newer catalog data from pi.dev as usual. The Nix workflow replaces the pin on `main` when it no longer matches the checkout, for example after a provider is added or gains a new model type. To refresh it by hand:

```bash
npm run update:model-catalog-pin
```

## Packages

This monorepo contains the Diffra CLI and its supporting libraries.

| Package | Description |
|---------|-------------|
| **[@diffra-ai/chord](packages/chord)** | Object runtime for apps across processes: contracts, documents, a store, links, plugins with hot reload, HTTP, workers, web and terminal clients |
| **[@diffra-ai/telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@diffra-ai/ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@diffra-ai/durable](packages/durable)** | Durable conversation, task, and document runtime |
| **[@diffra-ai/agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@diffra-ai/cli](packages/coding-agent)** | Interactive coding agent CLI |
| **[@diffra-ai/tui](packages/tui)** | Terminal UI library with differential rendering |

## Permissions & Containerization

Diffra does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Diffra. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `diffra` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `diffra` process in a local container for simple isolation.
- **OpenShell**: run the whole `diffra` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./diffra-test.sh         # Run diffra from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/diffra-packages
```

This refreshes model data before building `diffra-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Diffra dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/diffra-packages/manifest.json \
  --consumer ../my-project \
  --package @diffra-ai/durable \
  --package @diffra-ai/agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/diffra-packages/manifest.json \
  --consumer ../my-project \
  --package @diffra-ai/agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Diffra source.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `DIFFRA_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- Local release smoke tests and npm publication use the same tarball packer; npm publishes the validated tarballs rather than repacking workspace directories.
- Local release installs, documented npm installs, and `diffra update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## License

MIT

