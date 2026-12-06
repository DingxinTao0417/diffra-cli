# Changelog

## [Unreleased]

## [0.2.4] - 2026-12-06

### Breaking Changes

- Automatic compaction starts at a percentage of the model's context window: the new setting `compaction.thresholdPercent` (an integer from 1 to 100, default `80`, also allowed in `compaction.modelOverrides`) replaces `compaction.reserveTokens`, which is removed. Compaction now starts when the context exceeds `contextWindow * thresholdPercent / 100`. A `reserveTokens` left in `compaction` or in a model override is ignored, so such configs use the default 80% unless they set `thresholdPercent`. `SettingsManager.getCompactionReserveTokens()` is replaced by `getCompactionThresholdPercent(model?)` and the new setter `setCompactionThresholdPercent(percent)`, and `CompactionSettings` and `getCompactionSettings()` carry `thresholdPercent` instead of `reserveTokens`. `branchSummary.reserveTokens` is unchanged.

## [0.2.3] - 2026-11-27

### Fixed

- `ui-ux-pro-max` runs its search tool with `python -B`, so Python no longer writes `__pycache__` into the skill's folder, which broke the code signature of an app that bundles Diffra.

## [0.2.2] - 2026-11-27

### Added

- Five more built-in skills: `find-skills` finds and installs skills with the Skills CLI, into folders Diffra reads; `grill-me` (`/grill-me`) interviews you about a plan until every decision is settled; `handoff` (`/handoff`) writes a handoff document for another agent; `mcp-builder` guides building an MCP server and evaluates it with `diffra --print`; `ui-ux-pro-max` gives UI/UX guidance with a local search tool that needs Python 3. `grill-me` and `handoff` run only on request. Each is adapted from its upstream skill and keeps its license file.

### Fixed

- The default models of Mistral (`mistral-medium-latest`), Cloudflare Workers AI and Cloudflare AI Gateway (`@cf/zai-org/glm-5.3`) exist in the model catalog again; the previous defaults were removed upstream.

## [0.2.1] - 2026-11-23

### Fixed

- A prompt or custom message sent while a run that edited files was recording them at its end no longer sits in the queue until the next run; it runs once the run settles.

## [0.2.0] - 2026-11-22

### Breaking Changes

- `task_stop` is a core tool, registered while background commands or an extension's background tasks exist; extensions register their tasks with `diffra.registerTaskStopper()` instead of defining their own `task_stop`.
- "Yes, allow all edits this session" in an approval dialog now allows edits for the rest of the session without switching to `auto-edit`; the approval mode stays as it was.

### Added

- Structured decisions for hosts that render them: the optional `ExtensionUIContext` methods `approve`, `askQuestions` and `approvePlan`. Approvals carry the command or the edit's diff, why the call needs approval (mode, plan mode, auto mode, PreToolUse hook, sandbox), the "always" choice and an `explain()` on the fast model; denials can carry feedback for the model. Plan approvals carry the plan and its file in the project's `.diffra/plans/`, which the user may edit before approving, and can run the plan as a goal and switch the model and thinking level. Without these methods the built-in extensions ask with `select`, `confirm` and `input` as before.
- `ask_user_question`, a built-in tool with which the model asks one to four questions with options and an optional recommendation; the user picks options, answers freely or has no preference, and the answers stay in the transcript. It is allowed in every approval mode, including plan mode, and subagents do not get it.
- `explainToolCall()` explains a tool call in plain language with a given model.
- Per-turn file snapshots: the session records the files the `edit` and `write` tools changed in each run, with their content before and after it (files up to 1 MiB, stored next to the session file, not in it). `session.getTurnFileChanges()` lists them per turn with line counts, `session.undoTurn(turnId)` restores a turn's files and refuses when a later turn changed the same files or a file changed on disk since, and the `turn_files` session event announces each record and undo. Files changed only by shell commands are not recorded.
- The SDK exports `ApprovalMode`, `APPROVAL_MODES` and `APPROVAL_MODE_INFO`.
- Background shell commands: `bash` and `powershell` take `run_in_background`, return a task id at once, and keep the command running after the run; `bash_output` reads its new output and `task_stop` stops it with its child processes. A command that ends by itself sends the agent a `<task-notification>`. `session.getBackgroundCommands()`, `readBackgroundOutput()` and `stopBackgroundCommand()` and the `background_command_start`, `background_command_output` and `background_command_end` events let hosts list, stream and stop them; `dispose()` kills them.
- `findTrustRequiringProjectResources()` lists the project resources that make a folder need trust, for hosts that ask for it; the SDK also exports `getProjectTrustOptions()` and `getProjectTrustParentPath()`.

## [0.1.4] - 2026-11-22

### Added

- The SDK exports `builtInExtensions`, the extensions the CLI loads (approval modes, hooks, MCP, subagents, todo, memory, goals, loops and the others), so an SDK host can give its sessions the CLI's behavior by passing them to `extensionFactories`. It also exports `theme`, the current theme after `initTheme()`, for hosts that implement `ExtensionUIContext`.

## [0.1.3] - 2026-11-22

### Added

- `ExtensionMode` has a `"desktop"` value for SDK hosts that show extension UI in a desktop app, such as Diffra Desktop; bind it with `session.bindExtensions({ uiContext, mode: "desktop" })`. `ctx.hasUI` is true there, and as in RPC mode `custom()` returns `undefined` and component factories are ignored.

## [0.1.2] - 2026-11-21

### Added

- `todo_write`, a built-in tool (`builtin:todo`) for a user-visible task list, following Qwen Code's `todo_write`. It is off by default; enable it with `"defaultTools": ["+todo_write"]` or `--tools +todo_write`. Todos have an id, content, a status, and optional `blockedBy` dependencies. The list is stored in the session, so it survives resume and follows `/tree` and `/fork`, and a "Current tasks" panel shows unfinished todos during a run.
- `web_fetch` (`builtin:web-fetch`, active by default) fetches a URL, converts HTML to Markdown with turndown, and answers a prompt about the page with the new `fastModel` setting or the session model, following Qwen Code's `web_fetch`. Redirects to other hosts are reported instead of followed, binary content is saved to a temporary file (with a PDF's text extracted when `pdftotext` is installed), and pages are cached for 15 minutes. See [Fetch and Search the Web](docs/web-tools.md).
- `web_search` (`builtin:web-search`) searches through a DashScope search agent, following Qwen Code. It turns on when the session model is on a DashScope-compatible endpoint, or with the new `webSearch` setting or `WEB_SEARCH_*` environment variables; when it was turned on but cannot work, Diffra warns what is missing.
- Approval modes, following Qwen Code: `plan` (read-only, with the `exit_plan_mode` tool to approve a plan), `default` (ask before edits and commands), `auto-edit`, `auto` (a classifier model decides, with `permissions.autoMode` hints), and `yolo`. The default stays `yolo`, so nothing asks unless you switch. Switch with `/approval-mode`, `/plan`, `alt+m` (`app.approvalMode.cycle`), `--approval-mode`, or the `approvalMode` setting; "always allow" answers last for the session. Extensions get `diffra.getApprovalMode()`, `diffra.setApprovalMode()`, and the `approval_mode_change` event. See [Approve Tool Calls](docs/approval-modes.md).
- Subagents, following Qwen Code: the `agent` tool delegates a task to an agent with its own prompt, tools, and context, in the foreground or (by default) in the background with a `<task-notification>` when it finishes. Agents are defined in `.diffra/agents/` and the agent directory's `agents/`, with `general-purpose` and `Explore` built in; `/agents` creates and manages them, `/tasks` and `task_stop` list and cancel background ones, and the new `agents` setting controls background default, nesting depth, and parallel runs. See [Delegate to Subagents](docs/subagents.md).
- Hooks, following Qwen Code: command, http, and prompt hooks in the `hooks` setting run on `PreToolUse` (block, ask, or replace the input), `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit` (block or add context), `Stop` (keep the agent working), `SessionStart`, `SessionEnd`, `StopFailure`, `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, and `FileChanged`, with Qwen Code's JSON input and output and exit-code contract. Hooks of user and project settings add up; `disableAllHooks` turns them off and `/hooks` lists them. See [Run Hooks on Events](docs/hooks.md).
- Auto memory, following Qwen Code and on by default: memories live as Markdown files in a user directory and a per-repository project directory under the agent directory, with a rebuilt `MEMORY.md` index. Each run gets the memory policy and indexes in its system prompt plus memories that match the prompt; after a run a background agent saves durable facts you stated, and a daily background dream consolidates them. `/memory`, `/remember`, `/forget`, and `/dream` manage it; the new `memory` setting turns the background agents off. See [Keep Auto Memory](docs/memory.md).
- Goals, following Qwen Code: `/goal <objective>` keeps the agent working across turns until it proposes with the `update_goal` tool that the Goal is complete or blocked and an independent verifier model accepts the proposal from the evidence of the Goal's turns. `/goal edit`, `pause`, `resume`, and `clear` control it; Escape, three idle turns, or a failure pause it, and the new `goals` setting sets token, turn, and active-time budgets, after which the Goal gets one hand-off turn and stops. Goal state is recorded in the session and shown in the footer and as transcript cards. See [Work Toward a Goal](docs/goals.md).
- Scheduled tasks and `/loop`, following Qwen Code and on by default: `/loop 5m <prompt>` (or `<prompt> every 5m`) runs a prompt now and on an even cron schedule, `/loop <prompt>` lets the model pace follow-up checks with the new `loop_wakeup` tool, and a bare `/loop` keeps the conversation's work moving autonomously; `/loop list` and `/loop clear` manage them, and loops can work a `loop.md` task list. The new `cron_create`, `cron_list`, and `cron_delete` tools let the model schedule prompts in local time. Jobs are session-only, run only while Diffra is idle, and recurring ones expire after 7 days; the new `experimental.cron` and `experimental.cronRecurringMaxAgeDays` settings and `DIFFRA_DISABLE_CRON` control them. See [Schedule Prompts and Loops](docs/scheduled-tasks.md), which also covers time zones and daylight saving time.
- Git worktrees, following Qwen Code: `--worktree [name|#N|PR-url]` runs the session in a worktree under `.diffra/worktrees/` on a new `worktree-<name>` branch (or re-attaches to an existing one, or checks out a pull request), and the new `enter_worktree` and `exit_worktree` tools let the agent work in one mid-session. Removing a worktree refuses to lose uncommitted changes, unmerged commits, or another session's worktree. The active worktree shows in the footer and survives `/resume`; the new `worktree.symlinkDirectories` and `ui.hideBuiltinWorktreeIndicator` settings tune it. See [Work in a Git Worktree](docs/worktrees.md).
- LSP code intelligence, following Qwen Code, experimental and off by default: with `--experimental-lsp`, `DIFFRA_ENABLE_LSP=1`, or `tools.lspEnabled` in user settings, the language servers listed in the project's `.lsp.json` start with the session (only in an explicitly trusted folder), and the new `lsp` tool asks them for definitions, references, hover, document and workspace symbols, implementations, call hierarchy, diagnostics, and code actions. `/lsp` lists the servers. See [Use Language Servers](docs/lsp.md).
- Built-in skills `review` and `batch` with the commands `/review` and `/batch`, and the `/learn` command, following Qwen Code (`builtin:skills`): `/review` reviews local changes, a pull request, or a file with parallel reviewer subagents, verified findings with failure scenarios, a verdict, `--fix`, and `--comment` to post one GitHub review; `/batch` applies one operation to many files in parallel chunks; `/learn` turns a file, URL, or text into a project skill in `.diffra/skills/learned-skill-<name>/`. See [Review, Batch, and Learn](docs/builtin-skills.md).
- `diffra.getGlobalSettings()` returns the user's global settings alone, for options a project must not turn on.
- A sandbox for the model's commands and edits, off by default. The `sandbox` user setting (`mode`: `read-only` or `workspace-write`, `network`, `writableRoots`) limits what the `bash` and `powershell` tools and the `write` and `edit` tools may change: the working folder, the temp folder, and `writableRoots`, with `.git`, `.diffra`, and `.agents` kept read-only. macOS enforces it with Seatbelt. Windows runs commands through `diffra-sandbox.exe`, downloaded on first use: the default `unelevated` backend blocks writes but not deletes, reads, or the network, and uses the `powershell` tool instead of `bash`; the `elevated` backend, set up once with `diffra sandbox setup`, runs commands as a separate sandbox user that the firewall keeps offline. In `default`, `auto-edit`, and `auto` mode Diffra asks before running a blocked action without the sandbox. `diffra sandbox status` shows the settings. See [Sandbox Commands and Edits](docs/sandbox.md).

### Changed

- The plan-mode example extension's command is now `/plan-mode`, so it no longer collides with the built-in `/plan`.
- The input box is a rounded frame with a `❯` prompt and the diffra name on top. The model, thinking level, and context usage moved into its bottom border, and the footer fits on one line while it shows. Extension editors and terminals narrower than 20 columns keep the previous layout.
- The system theme keeps the accent, list bullets, custom message labels, and inline code on the logo's violet and cyan instead of the terminal palette's magenta slot, which some palettes make red.
- What's New and Extension Updates use the logo gradient for their title and rules, and the rules of selectors and dialogs run from the logo's cyan to violet.
- Your messages show in a graphite band, instead of blue, with a cyan-to-violet edge and the input box's `❯` prompt. Terminals that do not report their colors now get the dark or light theme's message band instead of none, so your messages no longer read like replies.
- Tool calls are rows instead of colored panels: a status dot (violet while running, green or red once finished) before the title, the duration after it, and the result hanging under `⎿`. Bash and codemode show `Took` only for results stored without a duration. Tools with `renderShell: "self"` still draw their own shell; the edit tool draws a matching row.

### Fixed

- On Windows, Bash commands no longer hang and fail when Git for Windows is installed outside `%ProgramFiles%` (for example `D:\Program Files\Git`). Diffra now finds Git Bash next to `git.exe` on `PATH` before falling back to the first `bash.exe` on `PATH`, which can be the WSL Store alias when WSL is not set up.

## [0.1.1] - 2026-11-20

### Changed

- Automatic `fd` and `ripgrep` downloads are pinned to fd 10.5.2 and ripgrep 15.2.0 and checked against built-in SHA-256 hashes before anything is written to disk. An archive that does not match is rejected with a warning. Intel macOS now gets fd 10.5.2 instead of 10.3.0.

## [0.1.0] - 2026-11-20

### Added

- First diffra release, forked from pi at [earendil-works/pi@780bf31](https://github.com/earendil-works/pi/tree/780bf31fcaeb252fa9b68df3964c735eae75bde3). Earlier history is in [pi's changelog for this package](https://github.com/earendil-works/pi/blob/780bf31fcaeb252fa9b68df3964c735eae75bde3/packages/coding-agent/CHANGELOG.md).
