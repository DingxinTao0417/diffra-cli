# Keep Auto Memory

Auto memory lets the agent keep notes across sessions: your preferences and corrections, decisions and context of a project, and pointers to external resources. Diffra saves them in the background after your turns, puts the relevant ones in front of the model, and consolidates them from time to time. It comes from the built-in extension `builtin:memory` and is on by default.

## Where memory lives

- **User memory**, shared by all projects: `<agent dir>/memories/` (`~/.diffra/agent/memories/` by default)
- **Project memory**, one per git repository (or per directory outside a repository): `<agent dir>/projects/<repository path>/memory/`

`DIFFRA_MEMORY_BASE_DIR` replaces the agent directory as the base. Each directory holds one Markdown file per memory under `user/`, `feedback/`, `project/`, or `reference/`, and a `MEMORY.md` index with one `- [Title](type/file.md) — hook` line per memory:

```markdown
---
name: Use pnpm
description: The user prefers pnpm over npm in every project
type: feedback
keywords: ["pnpm", "package manager"]
---
Use pnpm instead of npm.
**Why:** npm broke their lockfile workflow.
**How to apply:** for installs and scripts in any project.
```

| Type | Holds | Directory |
|---|---|---|
| `user` | Who you are: role, expertise, preferences | User |
| `feedback` | How you want the agent to work | User; project for a convention of one project |
| `project` | Goals, decisions, and constraints of the project | Project |
| `reference` | Links to dashboards, tickets, documents | Project; user for your own resources |

The index is rebuilt from the memory files after each background run: at most 200 lines and 25,000 characters, listing the 200 newest files. An entry that does not fit is left out whole, and the index ends with a warning that names what was left out.

## How memories are used

Each run gets the memory policy and both indexes in its system prompt. The policy tells the model where to save memories when you ask, how to choose the type, what not to save (code structure, git history, fix recipes, anything in AGENTS.md, task state), and to verify what a memory claims before relying on it.

Before your prompt, up to two memories that share the most words with it are added, with their age and a warning for memories older than a day. Meanwhile a model picks up to five more from the memories' titles, descriptions, and keywords; they join the run at its next turn, or are dropped when the run already ended. A memory is added at most once per session. The model is the [`fastModel`](settings.md) when set, otherwise the session model.

## How memories are saved

When you ask, the agent writes memory files itself. After a run that answered a new message of yours, a background extractor reads the conversation since the last extraction (up to 40 messages) and the existing memories, and saves durable facts you stated: one fact per file, updating instead of duplicating, never inferred facts or one-off requests. It skips a run in which the agent already wrote memory. Its file tools only reach the memory directories, and it cannot edit `MEMORY.md`. It runs on the `fastModel` or the session model, for up to 5 turns and 2 minutes.

Once a day has passed and 5 other sessions have run in the project since the last consolidation, a background dream consolidates the memory after a run: it merges duplicates, fixes stale facts, turns relative dates into absolute ones, and lists files to delete in `.dream-operations.json`, which Diffra applies. It runs for up to 8 turns and 5 minutes.

## Commands

| Command | Does |
|---|---|
| `/memory` | Show whether auto memory and dreaming are on and where memory lives; turn either on or off for this session; show an index |
| `/remember <text>` | Ask the agent to save `text` to the right memory directory and type |
| `/forget <text>` | Let a model pick the memories `text` describes and delete them |
| `/dream` | Consolidate now |

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `memory.enableManagedAutoMemory` | `true` | Save memories in the background after turns |
| `memory.enableManagedAutoDream` | `true` | Consolidate in the background |
| `memory.agentMaxTurns` | 5 (extractor), 8 (dream) | Turn limit of the background agents; `0` for none |
| `memory.agentTimeoutMinutes` | 2 (extractor), 5 (dream) | Time limit in minutes; `0` for none |

The background agents use model tokens on every turn they run. Turn `memory.enableManagedAutoMemory` off to stop that.

## Differences from Qwen Code

- Memory lives under the agent directory instead of `~/.qwen`, and the indexes are in the system prompt instead of being added at the end of each request.
- Only Qwen Code's default protocol is implemented: there are no `search_memory` and `manage_memory` tools (structured recall), no team memory, and no auto-skill review.
- `/memory` turns auto memory and dreaming on or off for the session only; set the `memory` settings to keep the change.
- Memory files have no `category` and `usage_scenarios` fields, and the dream does not read old session transcripts.
- `/dream` runs the background dreamer instead of asking the main agent.
