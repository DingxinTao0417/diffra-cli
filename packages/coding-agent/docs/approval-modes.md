# Approve Tool Calls

Approval modes decide which tool calls run without asking. Diffra starts in `yolo` mode, which runs every call without asking, as earlier versions did. The other modes ask before edits and commands, let a classifier decide, or keep the session read-only for planning.

| Mode | Edits | Shell commands | Other tools |
|---|---|---|---|
| `plan` | Blocked | Read-only commands run; state-modifying ones are blocked; others need a one-time approval | Read-only tools only |
| `default` (Ask Permissions) | Ask | Ask | Ask, except local read-only tools |
| `auto-edit` | Allowed | Ask | Ask, except local read-only tools |
| `auto` | Allowed inside the project; classifier elsewhere | Read-only commands run; classifier for the rest | Classifier, except local read-only tools |
| `yolo` (default) | Allowed | Allowed | Allowed |

Local read-only tools are `read`, `grep`, `find`, `ls`, `todo_write`, `tool_search`, `codemode` (its calls are checked one by one), and tools whose annotations mark them read-only without reaching the web. `web_fetch`, `web_search`, and read-only tools that reach the web run in plan mode but ask in `default` and `auto-edit` mode.

Approval modes come from the built-in extension `builtin:approval`. Disabling it (`-builtin:approval` in the `extensions` setting, or `--no-extensions`) removes the checks, so every call runs as in `yolo` mode. They do not restrict what an allowed call can reach; the [sandbox](sandbox.md) does, and in `default`, `auto-edit`, and `auto` mode Diffra asks before running an action the sandbox blocked without it. See [Run Diffra Safely](security.md).

## Change the mode

- Press `alt+m` (`app.approvalMode.cycle`) to step through `plan`, `default`, `auto-edit`, `auto`, and `yolo`. Qwen Code uses Shift+Tab for this; in Diffra Shift+Tab cycles the thinking level, so the approval mode has its own key. Rebind it in [keybindings.json](keybindings.md).
- `/approval-mode` opens a selector; `/approval-mode <mode>` switches directly. Add `--user` or `--project` to also save the mode as the default for new sessions, in your settings or the project's `.diffra/settings.json`.
- `/plan` enters plan mode, and `/plan <request>` enters it and sends the request. `/plan exit` returns to the mode you were in before.
- `--approval-mode <mode>` starts the session in a mode for this run.
- The `approvalMode` setting sets the mode new sessions start in.

The footer shows the mode unless it is `yolo`. A mode change is recorded in the session, so `--resume`, `/tree`, and `/fork` keep the mode of that branch.

## Approve calls

When a call needs approval, Diffra shows a dialog with three choices:

- **Yes, allow once** runs this call.
- **Yes, always allow** remembers the answer for the rest of the session: for shell commands, every command that starts with the same programs (for example `npm`); for edits, every edit, without changing the mode; for other tools, every call of that tool.
- **No** blocks the call, and the model is told you denied it.

Dialogs appear one at a time. Hosts that render approvals themselves (the desktop app) get the call as a structured request instead: the command or the edit's diff, why it needs approval (the mode, plan mode, auto mode, or a hook), what "always" would remember, and an explanation of the call by the fast model on request; denying can add a note for the model. See [Structured decisions](extensions.md#structured-decisions).

Without an interactive UI (print and JSON mode), a call that needs approval is blocked and the model is told why. Use `yolo` mode, or `auto` for calls the classifier can approve, in unattended runs.

## Plan mode

In plan mode the model explores with read-only tools and writes a plan. Every model request carries a reminder of the plan-mode rules, and the model calls `exit_plan_mode` with its plan when it is ready. The tool is declared to the model only in plan mode.

`exit_plan_mode` shows the plan and asks how to continue:

- **Yes, restore the previous mode** returns to the mode before plan mode.
- **Yes, and auto-accept edits** continues in `auto-edit`.
- **Yes, and manually approve edits** continues in `default`.
- **No, keep planning** stays in plan mode.

Hosts that render plan approvals (the desktop app) save the plan as a file in the project's `.diffra/plans/`, named after its first line; a revised plan replaces the file until one is approved. You can edit the file before approving, and the model then follows your version. These hosts can also run the plan as a goal, pick the model and thinking level to implement it with, or send feedback when you keep planning.

Only your answer approves a plan; no mode or setting approves it for you. When plan mode ends another way, such as with `/plan exit`, the next model request tells the model that plan mode is over and no plan approval is pending.

A shell command that is neither recognized as read-only nor as state-modifying asks for a one-time approval of that exact command. It does not approve related commands or the plan.

## Auto mode

In auto mode, edits inside the project and read-only commands run directly. Everything else goes to a classifier model: shell commands that are not read-only, `web_fetch` and `web_search`, edits outside the project, and other tools such as MCP tools. Edits inside the project to files that configure the agent or persist across sessions also go to the classifier: `.diffra/`, `.git/`, `.husky/`, `.github/workflows/`, `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, `package.json`, `.npmrc`, and `Makefile`. Symbolic links are resolved first, so a link out of the project counts as outside.

The classifier is the [`fastModel`](settings.md) when set, otherwise the session model. It sees the call and your latest message and answers whether to block it, with a reason. It follows a built-in policy: it allows reading, building, testing, installing project dependencies, and local edits; blocks deleting data outside the project, pushing, publishing, deploying, and sending data to third parties unless your latest message asked for exactly that; and always blocks destroying systems, running downloaded code, reading or sending credentials, persistence outside the project, weakening security, and force-pushing to `main` or `master`.

- A blocked call fails with the classifier's reason.
- When the classifier cannot answer (an error, a timeout, or an answer that is not the expected JSON), the call is blocked. After two such calls in a row, the next call asks you instead.
- After three blocks in a row, the third asks you instead, so the model does not loop on a blocked approach.

Add natural-language hints in the `permissions.autoMode` setting:

```json
{
  "approvalMode": "auto",
  "permissions": {
    "autoMode": {
      "hints": {
        "allow": ["Running pytest, mypy, and ruff in this repository"],
        "softDeny": ["Running database migrations"],
        "hardDeny": ["Any network call to intranet.example.com"]
      },
      "environment": ["Private monorepo; commits are signed"],
      "classifyAllShell": false,
      "classifier": { "timeouts": { "stage1Ms": 10000 } }
    }
  }
}
```

| Setting | Meaning |
|---|---|
| `hints.allow` | Actions to allow |
| `hints.softDeny` | Actions to block unless your latest message asked for exactly that action and scope; `hints.deny` is an older name |
| `hints.hardDeny` | Actions to block regardless of hints or your request |
| `environment` | Facts about the environment for the classifier |
| `classifyAllShell` | Send read-only shell commands to the classifier too (default `false`) |
| `classifier.timeouts.stage1Ms` | Time limit of one classifier request in milliseconds (default `10000`) |

Each hint is cut to 200 characters; each list keeps its first 50 entries and `environment` its first 20.

## Differences from Qwen Code

- The default mode is `yolo`, not `auto`, so existing sessions keep running without dialogs.
- The cycle key is `alt+m`, not Shift+Tab, which cycles the thinking level in Diffra.
- The classifier makes one request per call and returns its reason; Qwen Code runs a fast stage and, after a block, a second reviewing stage.
- There are no `permissions.allow`, `permissions.ask`, or `permissions.deny` rules. Session approvals are the only remembered answers, and they end with the session.
- Approved plans are kept in the session (the `exit_plan_mode` call). Only hosts that render plan approvals also write them to `.diffra/plans/` in the project.
