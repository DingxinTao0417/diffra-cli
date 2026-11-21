<p align="center">
  <a href="https://www.npmjs.com/package/@diffra-ai/cli"><img alt="npm" src="https://img.shields.io/npm/v/@diffra-ai/cli?style=flat-square&logo=npm&logoColor=white" /></a>
</p>

# Diffra

Diffra is a minimal, extensible agent harness that you can make your own.

Diffra is based on [pi](https://github.com/earendil-works/pi) (MIT).

Adapt Diffra to your workflows, not the other way around. Customize Diffra with [extensions](docs/extensions.md), [skills](docs/skills.md), [prompt templates](docs/prompt-templates.md), and [themes](docs/themes.md). Bundle them as [Diffra packages](docs/packages.md) and share via npm or git.

Diffra ships with powerful defaults but skips features like sub-agents and plan mode. Ask Diffra to build what you want, or install a package that does it your way.

Use Diffra [interactively](docs/usage.md), automate it in [print or JSON mode](docs/cli.md), control it over [RPC](docs/rpc.md), or build apps with the [Diffra TypeScript SDK](docs/sdk.md).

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

See the [documentation](docs/index.md) for full setup and usage instructions.

## Development

Clone the repository, install its dependencies, and run Diffra from source:

```bash
git clone https://github.com/DingxinTao0417/diffra-cli
cd diffra-cli
npm install --ignore-scripts
./diffra-test.sh
```

`diffra-test.sh` can be called from any directory and preserves the caller's working directory.

Before submitting changes, run:

```bash
npm run check
./test.sh
```

Read [CONTRIBUTING.md](https://github.com/DingxinTao0417/diffra-cli/blob/main/CONTRIBUTING.md) before opening an issue or pull request. Read [AGENTS.md](https://github.com/DingxinTao0417/diffra-cli/blob/main/AGENTS.md) for repository-specific implementation, testing, dependency, and release rules.

## License

MIT
