# Slash commands

Type `/` in Diffra's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current Diffra release.

Extensions, prompt templates, and skills can add commands. The command menu in Diffra is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/model [provider/model]` | Select a model |
| `/thinking [level]` | Set the thinking level |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/import <path>` | Import a JSONL session, preserving its ID and working directory |

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export the session as HTML or JSONL |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report for the Diffra developers |

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future Diffra processes |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable or disable, and change exposure |
| `/approval-mode [mode] [--user\|--project]` | Show or change the [approval mode](approval-modes.md); `--user` or `--project` also saves it as the default |
| `/agents [create\|manage]` | Create, view, edit, or delete [subagents](subagents.md) |
| `/tasks` | List background agents and [background shell commands](cli.md#background-commands) and their status |
| `/hooks` | List the configured [hooks](hooks.md) |
| `/memory` | Show [auto memory](memory.md) and turn it or dreaming on or off for the session |
| `/remember <text>` | Ask the agent to save something to auto memory |
| `/forget <text>` | Delete auto-memory entries that match a description |
| `/dream` | Consolidate auto memory now |
| `/goal [<objective> \| set \| edit \| pause \| resume \| clear]` | Show, set, or control a [Goal](goals.md) the agent works toward across turns |
| `/review [target] [--effort ...] [--comment] [--fix]` | Review local changes, a pull request, or a file with the built-in [review skill](builtin-skills.md#review) |
| `/batch <operation> <file-pattern>` | Apply one change to many files with parallel subagents ([batch skill](builtin-skills.md#batch)) |
| `/grill-me [topic]` | Have the agent interview you about a plan or design until every decision is settled ([grill-me skill](builtin-skills.md#grill-me)) |
| `/handoff [focus]` | Write a handoff document for a new session or another agent ([handoff skill](builtin-skills.md#handoff)) |
| `/learn <path\|URL\|text> [focus]` | Turn a source into a project skill under `.diffra/skills/` ([details](builtin-skills.md#learn)) |
| `/lsp` | List the [language servers](lsp.md) of the project and their status (when LSP is on) |
| `/loop [interval] [prompt] \| list \| clear` | Run a prompt now and again on an interval or at the model's pace; see [Schedule Prompts and Loops](scheduled-tasks.md) |
| `/plan [request]` | Enter plan mode, optionally sending a request; `/plan exit` returns to the previous mode |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, and context files |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Diffra |

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Use `/reload` after adding or changing a discovered command resource. See [Extensions](extensions.md), [Prompt Templates](prompt-templates.md), and [Skills](skills.md) for their loading and naming rules.
