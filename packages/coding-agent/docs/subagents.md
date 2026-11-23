# Delegate to Subagents

The `agent` tool lets the model hand a task to a subagent: a separate agent with its own system prompt, its own tool set, and its own context. A subagent does not see the conversation; it gets the task prompt and returns a final answer. Subagents come from the built-in extension `builtin:agents`.

## Agents

Diffra ships two agents:

| Agent | Tools | Use |
|---|---|---|
| `general-purpose` (default) | Every tool the main agent can call | Research, searches, and multi-step tasks |
| `Explore` | `read`, `grep`, `find`, `ls`, `bash`, `web_fetch` | Fast read-only exploration; say "quick", "medium", or "very thorough" |

Define your own as Markdown files with YAML frontmatter, one agent per file:

- `.diffra/agents/<name>.md` in the project (loaded only in a trusted project)
- `agents/<name>.md` in your agent directory (`~/.diffra/agent/agents/` by default)

A project agent hides a user agent of the same name, and both hide a built-in one; names compare case-insensitively.

```markdown
---
name: reviewer
description: Use this agent to review a change for bugs before it is committed.
tools: read, grep, find, bash
model: fast
color: purple
maxTurns: 20
---

You review code changes. Read the diff, look for correctness bugs and missing tests,
and report each finding with its file, line, and why it is wrong.
```

The body is the agent's system prompt. `${task_prompt}` in it is replaced by the task the model sends. Diffra appends rules for non-interactive work (do not ask the user questions; end with the final result) and the working directory, platform, and date.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | 2-50 letters, digits, `-`, and `_`; not starting or ending with `-` or `_`; not `self`, `system`, `user`, `model`, `tool`, `config`, `default`, or `main` |
| `description` | yes | When to use the agent; the model sees it in the `agent` tool's description |
| `tools` | no | Tools the agent may use, as a list or a comma-separated string. Omitted or empty: every tool the main agent can call |
| `disallowedTools` | no | Tools to remove; `mcp__<server>` removes a whole MCP server |
| `model` | no | `inherit` (default), `fast` (the [`fastModel`](settings.md) setting), or `provider/model-id` |
| `approvalMode` | no | `plan`, `default`, `auto-edit`, `auto`, or `yolo` for the agent's calls (see below) |
| `maxTurns` | no | Turn limit; `runConfig.max_turns` is the older spelling |
| `runConfig.max_time_minutes` | no | Time limit in minutes |
| `background` | no | Run in the background unless the call says otherwise |
| `color` | no | `red`, `blue`, `green`, `yellow`, `purple`, `orange`, `pink`, or `cyan` |

The system prompt must be at least 10 characters long. Files that fail to load are skipped with a warning, for example `Validation failed: Name must be at least 2 characters long`.

## The agent tool

| Parameter | Required | Meaning |
|---|---|---|
| `description` | yes | A short (3-5 word) description of the task |
| `prompt` | yes | The task for the agent |
| `subagent_type` | no | The agent to use; `general-purpose` when omitted |
| `run_in_background` | no | `false` waits for the answer; `true` returns at once |

A subagent never gets `todo_write`, `exit_plan_mode`, `ask_user_question`, or `task_stop`. It gets `agent` only while it may nest: subagents can start subagents up to `agents.maxSubagentDepth` levels (default 5); `1` stops nesting. Nested agents always run in the foreground.

Without a limit in its definition, a subagent runs until it answers. Its answer becomes the tool result. When it stops early, the result says why and includes what it produced, for example `Subagent did not complete (terminate mode: MAX_TURNS). It ran out of turns, ...`. Its model usage counts toward the session's usage.

While a foreground subagent runs, its row shows its recent tool calls, tool uses, and tokens; `ctrl+o` expands the row to every recent call and the final answer.

## Background agents

Agents run in the background unless the call sets `run_in_background: false`, the definition sets `background: false`, or the `agents.defaultBackground` setting is `false`. The call returns a `task_id` at once. A panel above the editor lists running background agents with their latest tool call. When an agent finishes, Diffra adds a `<task-notification>` message with its status, result, and usage; it starts a new turn when the main agent is idle and waits for the current run otherwise.

At most `agents.maxParallelAgents` (default 10) background agents run at once; others wait in order. The model cancels one with `task_stop` (`task_id`), which also stops [background shell commands](cli.md#background-commands), and `/tasks` lists both. Starting, resuming, or forking a session, and quitting, cancels running background agents.

## Approval

Each tool call of a subagent goes through the same checks as the main agent's calls, with the subagent's [approval mode](approval-modes.md):

- A `yolo`, `auto-edit`, or `auto` session passes its mode on.
- Otherwise the definition's `approvalMode` applies; `yolo`, `auto-edit`, and `auto` from a definition apply only in a trusted project.
- Otherwise a session in plan mode keeps its subagents in plan mode, and in a trusted project subagents of an asking session run in `auto-edit`.

A background agent cannot show a dialog: a call that would need your approval is denied, and the agent is told to ask for a foreground run.

## Manage agents

- `/agents create` creates an agent step by step: where to save it, then either a description that the model turns into a name, description, and prompt, or the name, prompt, and description you enter; then a tool preset (all tools, read-only, read and edit, or read, edit, and execution) and a color.
- `/agents manage` (or `/agents`) lists the agents and lets you view one, edit a project or user agent's prompt, or delete it.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `agents.defaultBackground` | `true` | Run agents in the background when neither the call nor the definition says otherwise |
| `agents.maxSubagentDepth` | `5` | Nesting levels, from 1 to 100 |
| `agents.maxParallelAgents` | `10` | Background agents that run at once |

## Differences from Qwen Code

- Built-in agents are `general-purpose` and `Explore`; Qwen Code's `statusline-setup`, `review-agent`, and the external `claude-code` and `codex` executors are not included.
- The `agent` tool has no `isolation`, `working_dir`, `fork_*`, `model` grade, or team parameters, and there is no `fork` agent type. `task` is not registered as an alias.
- There are no `list_agents` and `send_message` tools; a background agent cannot be messaged or resumed after it finishes.
- Definitions do not support `mcpServers`, `hooks`, `executor`, or `executionBackend`, and the system prompt does not include project context files.
- The nesting limit is `agents.maxSubagentDepth` instead of `model.maxSubagentDepth`.
