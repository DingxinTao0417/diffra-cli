---
name: handoff
description: Compact the current conversation into a handoff document for another agent to pick up. Takes an optional description of what the next session will be used for.
disable-model-invocation: true
license: MIT (see LICENSE). Adapted for Diffra from mattpocock/skills.
---

# Handoff

Write a handoff document summarizing the current conversation so a fresh agent, in a new Diffra session or another tool, can continue the work without reading this conversation.

## Where to save it

Save it in the operating system's temporary directory, not the workspace: `$TMPDIR`, else `/tmp`; `%TEMP%` on Windows. Name it `handoff-<short-topic>-<YYYYMMDD-HHMM>.md`. Tell the user the full path when you are done, so they can attach it with `@<path>` or point the next agent at it.

## What it contains

- **Goal**: what the user is trying to achieve, in their words where possible.
- **State**: what is done, what is in progress, and what is left, with the files, branches, and commands involved.
- **Decisions**: what was decided and why, and the alternatives that were rejected.
- **Open questions and risks**: what is still undecided or unverified, and anything that failed and how.
- **Next steps**: the first concrete things the next agent should do.
- **Suggested skills**: the skills the next agent should load, named as `/skill:<name>`, for example `/skill:review` before committing.

Do not duplicate what other artifacts already hold (specs, plans in `.diffra/plans/`, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact secrets and personal data: API keys, tokens, passwords, and personally identifiable information. Write `<REDACTED>` in their place.

## Arguments

If the user passed arguments, treat them as a description of what the next session will focus on, and tailor the document to it: keep what that work needs and leave out the rest.
