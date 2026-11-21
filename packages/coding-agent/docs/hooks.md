# Run Hooks on Events

Hooks run your commands, HTTP endpoints, or prompts when something happens in a session: before and after tool calls, when you submit a prompt, when the agent is about to stop, when a session starts or ends, around compaction, when subagents start and stop, and when watched files change. A hook can block a tool call or a prompt, change a tool's input, add context for the model, or keep the agent working. Hooks come from the built-in extension `builtin:hooks` and are on by default; `"disableAllHooks": true` turns them off.

## Configure hooks

Declare hooks in the `hooks` setting of `~/.diffra/agent/settings.json` or a project's `.diffra/settings.json`. Each event has matcher groups, and each group has hooks:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "bash",
        "hooks": [{ "type": "command", "command": "node .diffra/hooks/check-command.js", "timeout": 10 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [{ "type": "command", "command": "npx prettier --write \"$(jq -r .tool_input.path)\"" }]
      }
    ]
  }
}
```

The hooks of user and project settings all run; in a sequential group, project hooks come first. Project settings, and with them project hooks, load only in a [trusted project](configuration.md). The same hook listed twice runs once.

| Field | Hook types | Meaning |
|---|---|---|
| `type` | all | `command`, `http`, or `prompt` |
| `command` | command | Shell command; it gets the event as JSON on stdin |
| `url` | http | Endpoint that gets the event as a JSON `POST` body |
| `prompt` | prompt | Prompt for a model; `$ARGUMENTS` becomes the event JSON |
| `model` | prompt | `provider/model-id`; default: the [`fastModel`](settings.md) or the session model |
| `timeout` | all | Seconds; defaults: command 60, http 600, prompt 30. A command timeout of 1000 or more is read as milliseconds |
| `async` | command | Run without waiting; what it prints reaches the model with your next prompt. At most 10 run at once |
| `env` | command | Extra environment variables |
| `shell` | command | `bash` (the default shell, see [Shell](settings.md#shell)) or `powershell` |
| `headers`, `allowedEnvVars` | http | Request headers; `$VAR` and `${VAR}` in them expand only for names in `allowedEnvVars` |
| `once` | http | Run once per event per session |
| `name`, `description`, `statusMessage` | all | Shown in `/hooks`; `statusMessage` shows in the footer while the hook runs |

A group's `matcher` selects what the hooks run for: empty, `*`, or `.*` match everything; an exact name matches; `A|B` lists names; anything else is a regular expression, not anchored. Tool matchers also accept Claude Code tool names: `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`, `LS`, `WebFetch`, `WebSearch`, `Task`/`Agent`, `TodoWrite`. A group with `"sequential": true` makes the event's hooks run one after another, and each sees the changes of the ones before; otherwise they run in parallel.

## Events

Every hook gets `hook_event_name`, `session_id`, `transcript_path` (the session file), `cwd`, `timestamp`, and `permission_mode` (`plan`, `default`, `auto_edit`, `auto`, or `yolo`), plus the event's fields:

| Event | When | Matcher | Fields | Can |
|---|---|---|---|---|
| `PreToolUse` | Before a tool call runs, before [approval](approval-modes.md) checks | tool name | `tool_name`, `tool_input`, `tool_use_id` | Block, ask, replace the input, add context |
| `PostToolUse` | After a successful call | tool name | `tool_name`, `tool_input`, `tool_response`, `tool_use_id` | Add context, stop the run |
| `PostToolUseFailure` | After a failed call | tool name | `tool_name`, `tool_input`, `error`, `tool_use_id` | Add context, stop the run |
| `UserPromptSubmit` | Before your prompt is sent | none | `prompt`, `submitted_prompt` | Block the prompt, add context |
| `Stop` | When the agent is about to finish | none | `stop_hook_active`, `last_assistant_message` | Keep the agent working |
| `StopFailure` | When a run ends with an error | error | `error`, `last_assistant_message` | Nothing |
| `SessionStart` | When a session starts, resumes, clears, or forks | source: `startup`, `resume`, `clear`, `branch` | `source`, `model` | Add context, watch files |
| `SessionEnd` | When the session ends | reason | `reason` | Nothing |
| `SubagentStart` | When a [subagent](subagents.md) starts | agent type | `agent_id`, `agent_type` | Nothing |
| `SubagentStop` | When a subagent finishes | agent type | `agent_id`, `agent_type`, `last_assistant_message` | Nothing |
| `PreCompact` | Before compaction | `manual` or `auto` | `trigger`, `custom_instructions` | Nothing |
| `PostCompact` | After compaction | `manual` or `auto` | `trigger`, `compact_summary` | Nothing |
| `FileChanged` | When a watched file is added, changed, or deleted | file name | `file_path`, `event` (`add`, `change`, `unlink`) | Watch files |

## Hook results

A command hook's exit code decides what happens:

- **0**: success. Stdout may be a JSON object (below). Plain text is context for the model on `SessionStart` and `UserPromptSubmit` and a message for you on other events.
- **2**: block. Stderr is the reason (or a JSON object). It blocks `PreToolUse`, `UserPromptSubmit`, and `Stop` (which then keeps the agent working).
- **Anything else**: a warning; nothing is blocked. Failures, timeouts, and invalid JSON never stop Diffra.

The JSON object can have:

| Field | Meaning |
|---|---|
| `decision` | `block` or `deny` blocks (as exit code 2); `allow`, `approve`, and `ask` matter for `PreToolUse` |
| `reason` | Why; given to the model when a call is blocked or the agent continues |
| `continue` | `false` stops: the tool call is blocked or the run stops, and on `Stop` the agent continues |
| `stopReason` | The reason for `continue: false` |
| `systemMessage` | A message shown to you |
| `suppressOutput` | Do not show `systemMessage` |
| `hookSpecificOutput.permissionDecision` | `PreToolUse`: `allow`, `ask` (you confirm in a dialog; without a UI it is denied), or `deny`, with `permissionDecisionReason` |
| `hookSpecificOutput.updatedInput` | `PreToolUse`: the complete replacement tool input |
| `hookSpecificOutput.additionalContext` | Context for the model: added to the tool result for tool events, sent with the next prompt for `UserPromptSubmit` and `SessionStart` |
| `hookSpecificOutput.watchPaths` | `SessionStart` and `FileChanged`: absolute files or directories to watch; a list replaces the previous one, `[]` clears it |

When several hooks run for an event, any block blocks, the strictest `permissionDecision` wins (`deny`, then `ask`, then `allow`), the last `updatedInput` wins, and all contexts are kept. `PreToolUse` `allow` does not skip approval checks.

A `Stop` hook that keeps blocking stops being obeyed after 8 times in a row. An HTTP hook succeeds with any 2xx response; a JSON body (with `Content-Type: application/json`) is read like stdout, other text becomes a message. A prompt hook's model answers `{"ok": true}`, or `{"ok": false, "reason": "..."}` to block.

Command hooks run in the session's working directory with `DIFFRA_PROJECT_DIR` (and `CLAUDE_PROJECT_DIR`, for hooks written for Claude Code) set to it. Stdout and stderr are each read up to 1 MiB. A hook that runs past its timeout is killed.

## Watch files

`FileChanged` hooks run for files named in their matcher, such as `"matcher": "package.json|.env"`: plain file names, resolved against the working directory, also when they do not exist yet. `SessionStart` and `FileChanged` hooks can add absolute files or directories (watched recursively, without `.git` and `node_modules`) through `watchPaths`. Changes are reported once writes settle for 200 ms.

## List hooks

`/hooks` lists the configured hooks by event and matcher.

## Differences from Qwen Code

- Events not supported: `PostToolBatch`, `UserPromptExpansion`, `SessionDelete`, `MessageDisplay`, `Notification`, `PermissionRequest`, `PermissionDenied`, `TodoCreated`, `TodoCompleted`, and `InstructionsLoaded`. Configuring them shows a warning.
- `SubagentStop` cannot keep a subagent working, and `StopFailure` reports the error as `unknown`.
- `PreToolUse` runs after Diffra validates the tool input, and a replacement input is not validated again.
- Project hooks need a trusted project; there is no separate approval dialog for a project's hooks block.
- Hooks get `DIFFRA_PROJECT_DIR` instead of `QWEN_PROJECT_DIR`, and context is wrapped in `<diffra:hook-context>`.
- A hook past its timeout is killed at once, without a grace period. HTTP hooks have no URL allowlist or private-network block.
- `/hooks` prints the list instead of opening a browser dialog.
