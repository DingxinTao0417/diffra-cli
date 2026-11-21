---
name: batch
description: Apply one change to many files in parallel with subagents - for example "add a license header to src/**/*.ts" or "convert these tests to async/await". Use when the user wants the same edit made across a set of files. Arguments - <operation> <file-pattern>.
---

# Apply an operation to many files

Split a set of files into chunks and let parallel subagents apply the same operation to each chunk, then report what happened to every file. All workers edit the same working tree; there is no isolation.

## 1. Understand the request

Read the operation (what to change) and the file pattern (a glob such as `src/**/*.ts`) from the arguments after `/batch`. If either is missing or unclear, ask the user for it and stop until they answer.

If the user asks for a preview or dry run, do steps 2 and 3, show the file list, the chunk plan, and the operation, then ask whether to proceed.

## 2. Find the files

Find the files matching the pattern. Leave out, without asking:

- `node_modules`, `dist`, `build`, `.git`, and other generated or vendored directories
- tests: `*.test.*`, `*.spec.*`, files under `__tests__` (unless the operation is about tests)
- lock files, minified files (`*.min.js`), binary files, and files over 500 KB

Then:

- No files: say so and stop.
- More than 100 files: say how many matched, suggest a narrower pattern, and stop.
- More than 50 files: list the count and the files, then go on.

## 3. Plan the chunks

| Files | Chunks |
|---|---|
| 1-5 | 1 |
| 6-15 | 2 |
| 16-30 | 3 |
| 31-50 | 4 |
| 51-100 | 5 |

Keep 3 to 15 files in a chunk, and at most 5 chunks. Keep files of the same directory together.

## 4. Run the workers

Start one subagent per chunk with the `agent` tool, all in one message: `subagent_type: "general-purpose"`, `run_in_background: false`, and a short `description` such as `batch 2/4`. Give each worker this brief:

- The operation, exactly as the user asked for it.
- Its files, as a list of paths.
- Make the smallest change that does the operation; keep each file's style; do not touch tests or files outside the list.
- Keep going when one file fails.
- Reply with one line per file: `SUCCESS: <path> - <what changed>`, `FAILED: <path> - <why>`, or `SKIPPED: <path> - <why>`.

## 5. Report

Collect the workers' lines. A failed worker does not stop the others: report its files as failed, with the reason. Then answer with:

```markdown
### Batch Operation Complete

**Operation:** <operation>
**Files discovered:** <n>
**Chunks:** <n>

| Status | Count |
|---|---|
| Success | <n> |
| Failed | <n> |
| Skipped | <n> |

**Succeeded:** <paths>
**Failed:** <path - reason>
**Skipped:** <path - reason>
```

Leave out empty lists.
