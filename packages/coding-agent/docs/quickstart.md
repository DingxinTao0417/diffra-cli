# Quickstart

Diffra runs in your terminal and works with files on your machine. To use it, you need access to a model through a supported provider. This can be a subscription, an API key, or a local model.

For native Windows setup, read [Windows Setup](windows.md). For Android, read [Termux Setup](termux.md).

## 1. Install Diffra

Install Diffra with the installer on macOS, Linux, or Windows:

```bash tab="macOS / Linux"
curl -fsSL https://pi.dev/install.sh | sh
```

```powershell tab="Windows"
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

Both installers pin all dependencies and update Diffra with `diffra update`. Alternatively, install Diffra from npm, which does not pin transitive dependencies. This requires Node.js 22.19 or newer:

```bash
npm install -g --ignore-scripts @diffra-ai/cli
```

Diffra does not require dependency lifecycle scripts for a normal npm installation.

With Nix on macOS or Linux, install the latest release from Diffra's flake. Nix builds Diffra from source:

```bash
nix profile add github:DingxinTao0417/diffra-cli/stable
```

Older Nix versions use `nix profile install` instead. Update with `nix profile upgrade diffra`; `diffra update` cannot update a Nix installation. To pin a release, use a tag such as `github:DingxinTao0417/diffra-cli/v1.0.0`.

Verify the installation:

```bash
diffra --version
```

## 2. Start Diffra

Change to the folder you want Diffra to work with, then start it:

```bash
cd /path/to/folder
diffra
```

The working folder helps Diffra discover relevant files, instructions, and configuration. Diffra also uses it to group saved sessions.

<p align="center"><img src="images/interactive-mode.png" alt="Diffra running in a terminal with a conversation, input editor, and status footer" width="750"></p>

The interface shows your conversation, an editor for prompts and commands, and a footer with the current folder, model, and session status. See [Use Diffra in the terminal](usage.md) to learn how to add files, run commands, direct ongoing work, and manage results.

## 3. Choose a model

A **model** generates Diffra's responses. A **provider** is the service or account Diffra uses to access that model.

In Diffra, run:

```text
/login
```

Choose a provider, then follow the prompts to use a subscription or store an API key. Run `/model` afterward if you want to select a different available model.

See [Choose a model and provider](models.md) for supported providers, environment-variable authentication, local models, and custom endpoints.

## 4. Give Diffra a task

Diffra shows each file read, search, command, and edit it performs. It does not ask before every tool call.

Enter a task that matches your work, for example:

```text
Summarize @meeting-notes.md and save the action items to action-items.md.
```

```text
Explain how this repository is structured and how to run its checks.
```

```text
Compare @previous.csv with @current.csv and summarize the important changes.
```

Type `@` in the editor to search for a file instead of entering its full path. When Diffra finishes, review its response and any changed files. Use version control or backups for important work. For untrusted or unattended work, use a container or another sandbox. See [Security](security.md).

## Continue later

Diffra saves sessions automatically. Exit Diffra, then resume the most recent session for the same working folder with:

```bash
diffra --continue
```

Use `/resume` to choose another saved session. See [Continue or branch a session](sessions.md) for session naming, branching, compaction, export, and sharing.

## Next steps

- [Use Diffra interactively](usage.md) to learn input, commands, shortcuts, and queued messages.
- [Add instructions](configuration.md#context-files) that Diffra should follow whenever it works in a folder.
- [Choose a model and provider](models.md).

### Choose how to customize Diffra

Start with the least powerful mechanism that meets your need:

| Need | Start with |
|---|---|
| Give Diffra persistent instructions for a folder | [`AGENTS.md`](configuration.md#context-files) |
| Reuse a prompt from the `/` menu | [Prompt template](prompt-templates.md) |
| Add task-specific instructions and supporting files | [Skill](skills.md) |
| Add executable tools, commands, or event handlers | [Extension](extensions.md) |
| Build a custom terminal component | [Terminal UI](tui.md) |
| Connect an unsupported model service | [Custom provider](custom-provider.md) |
| Install or distribute several resources | [Diffra package](packages.md) |

## Uninstall Diffra

If you installed Diffra with npm, run:

```bash
npm uninstall -g @diffra-ai/cli
```

If you used the installer, run it again and choose **Uninstall Diffra**:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

If you installed Diffra with Nix, run:

```bash
nix profile remove diffra
```

None of these methods removes configuration, credentials, sessions, or installed Diffra packages from `~/.diffra/agent/`.
