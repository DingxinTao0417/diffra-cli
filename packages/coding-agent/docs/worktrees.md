# Work in a Git Worktree

A git worktree is a second checkout of the same repository on its own branch. Working in one keeps the agent's changes away from your main checkout until you merge them. Diffra keeps its worktrees at `<repository root>/.diffra/worktrees/<name>`, each on a new branch `worktree-<name>` created from the branch that was checked out. Worktrees come from the built-in extension `builtin:worktree`.

## Start a session in a worktree

```bash
diffra --worktree              # a new worktree with a generated name, such as swift-otter-1a2b3c
diffra --worktree feature-x    # a new worktree named feature-x, or the existing one with that name
diffra --worktree '#123'       # pull request 123: fetches origin pull/123/head into worktree pr-123
diffra --worktree https://github.com/owner/repo/pull/123
```

Diffra creates the worktree before the first turn and runs the whole session in it: tools, project settings, and the session's directory are the worktree's. Paths in `-e`, `--skill`, `--prompt-template`, `--theme`, `--session-dir`, and `@file` arguments still resolve against the directory you started in.

A value after `--worktree` is always read as the name: `diffra --worktree "fix the bug"` fails because the name is invalid. Put the prompt after another flag, or use `--worktree=<name>`.

## Let the agent enter one

When you ask for a worktree mid-session, the agent calls `enter_worktree` with an optional `name`. The session's directory does not change: the agent is told to use the worktree's absolute path for every file operation and command until it calls `exit_worktree`.

`exit_worktree` takes the `name` and an `action`:

- `keep` leaves the worktree and its branch on disk.
- `remove` deletes the worktree and its branch. It refuses when the worktree has uncommitted changes or untracked files (unless `discard_changes` is `true`), when its branch has commits that no other branch or remote branch has, when another session created it, or when it is the worktree the session runs in.

In the `default` and `auto-edit` approval modes both tools ask first.

## What else happens

- `/.diffra/worktrees/` and the `.diffra-session` marker (which records the session that created a worktree) are added to the repository's `.git/info/exclude`, so they do not show up in `git status`.
- The footer shows `⎇ <branch> (<name>)` while a worktree is active. `"ui": { "hideBuiltinWorktreeIndicator": true }` hides it.
- The active worktree is recorded in the session. When you resume the session, the agent is reminded to keep using its path; a worktree that no longer exists is forgotten.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `worktree.symlinkDirectories` | unset | Directories relative to the repository root, such as `["node_modules"]`, linked into new worktrees instead of being reinstalled. Absolute paths, entries with `..`, missing sources, and existing targets are skipped |
| `ui.hideBuiltinWorktreeIndicator` | `false` | Hide the worktree in the footer |

## Differences from Qwen Code

- The `agent` tool has no `isolation: "worktree"` option: subagents run their tools through the main session, which has one working directory. There is no cleanup of old agent worktrees either.
- Leaving Diffra does not offer to keep or remove the worktree; use `exit_worktree` or `git worktree remove`.
- Ownership is checked against the session id only: a worktree created by another session cannot be removed with `exit_worktree`, even after that session ended.
- After `exit_worktree` with `keep`, the worktree is no longer the session's active worktree.
- A detached HEAD still gets a `worktree-<name>` branch at that commit, so its commits are never left without a branch.

## Sandbox

Diffra has no built-in sandbox. Qwen Code's sandboxes need Docker or Podman with a published Qwen Code image, macOS `sandbox-exec`, or Linux bubblewrap or Landlock; none of them run on Windows natively. To isolate Diffra, run it in a container or virtual machine: see [Run Diffra in an isolated environment](containerization.md).
