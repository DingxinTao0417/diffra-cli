---
name: review
description: Review code changes for bugs, security problems, and quality issues - local uncommitted changes, a GitHub pull request, or a file. Use when the user asks for a code review. Arguments - [pr-number|pr-url|file-path] [--effort low|medium|high] [--severity-floor critical|suggestion] [--comment] [--fix].
---

# Review code changes

Review a change the way a careful senior engineer would: find real defects, prove each one with a concrete failure scenario, and report them by severity. Do not call `todo_write` during a review. Write terminal output in the user's language; text posted to a pull request in the language of that pull request.

## 1. Scope, flags, and effort

Read the arguments after `/review`:

- No target: the local uncommitted changes - `git diff HEAD` plus untracked files (`git status --porcelain`, then read the new files). If there is nothing, say "Nothing to review" and stop. Do not start subagents.
- A number, `#123`, or a pull request URL of this repository: that pull request. Use `gh pr view <n> --json number,title,body,author,baseRefName,headRefName,headRefOid,url` and `gh pr diff <n>`. A URL of another repository: review its diff only (`gh pr diff <url>`); do not check it out, build, or test.
- A file path: review that whole file as it is now.

Flags:

- `--effort low|medium|high`: how deep to go. Default: `high` for a pull request, `medium` otherwise.
- `--severity-floor critical|suggestion`: leave out findings below this severity.
- `--comment`: post the review to the pull request (pull requests only; it raises effort to `high`). On another target, say it was ignored and go on.
- `--fix`: apply the fixes (local changes and files only; it raises `low` effort to `medium`). On a pull request, say it was ignored and go on.

Tell the user in one line what you review and at which effort.

## 2. Project review rules

Read whichever of these exist and apply them on top of this skill: `.diffra/review-rules.md`, `.github/copilot-instructions.md`, and the `## Code Review` section of `AGENTS.md`. For a pull request, read them from the base branch (`git show origin/<base>:<path>`), not from the change under review.

## 3. Find issues

Every finding names a file and line, a severity, a failure scenario (concrete input or state, and the wrong result or crash it causes), and a suggested fix. No scenario, no finding. Ignore style that the project's formatter or linter already enforces.

Severity:

- **Critical**: wrong results, crashes, data loss, security holes, broken builds or tests.
- **Suggestion**: a real problem with smaller impact, such as missing error handling, a leak, a race, an untested edge case, or misleading behavior.
- **Nice to have**: readability and simplification. Shown in the terminal only.

**Low effort**: review the diff yourself in one pass from three to six angles (logic, edge cases, error handling, security, tests). Do not start subagents. Findings are unverified and there is no verdict.

**Medium and high effort**: start reviewer subagents with the `agent` tool, all in one message, `subagent_type: "general-purpose"` and `run_in_background: false`. Give each the diff (or its chunk), the review rules, the finding format above, and one angle:

1. Correctness, line by line: logic errors, off-by-one, wrong conditions, null and undefined handling.
2. Removed or changed behavior: what callers relied on that no longer holds.
3. Cross-file impact: callers, implementations, and configuration the diff does not show; read them.
4. Language and framework pitfalls: async errors, resource cleanup, mutation of shared state, type escapes.
5. Security: injection, path traversal, secrets, missing authorization, unsafe deserialization.
6. Reuse and consistency: duplicated helpers, code that ignores the project's conventions.
7. Performance: work that grows with input size, repeated I/O, unbounded memory.
8. Tests: changed behavior without tests, tests that cannot fail.
9. Build and test (high effort only): run the project's own check and test commands and report failures caused by the change.

Use up to 6 subagents at medium effort and up to 12 at high effort. For a diff over about 500 changed lines, also split it into chunks of about 400 lines, one subagent per chunk with angle 1, and keep the cross-cutting angles on the whole diff.

## 4. Verify

Merge duplicate findings. Then check each one against the code: read the lines it cites and the code around them.

- Drop a finding the code contradicts.
- Reject a Critical finding only by quoting the code that contradicts it; if you cannot, keep it but mark it low confidence.
- At high effort, verify with fresh subagents, at most 8 findings each, and give them the code, not your conclusion.

Low-confidence findings go to a separate "Needs Human Review" section and are never posted.

At high effort, run a reverse audit afterwards: ask one fresh subagent what the review missed, given the diff and the findings so far. Repeat until two rounds in a row find nothing new, at most three rounds.

## 5. Report

Present the findings grouped by severity, most severe first, each with `file:line`, the problem, the failure scenario, and the fix. Then "Needs Human Review", then a verdict:

- High effort: **Approve**, **Request changes** (any high-confidence Critical), or **Comment**.
- Medium effort: Request changes or Comment (an approval becomes Comment).
- Low effort: no verdict.

Save the report as `.diffra/reviews/<YYYY-MM-DD>-<HHMMSS>-<target>.md`, with the target as `local`, `pr-<n>`, or the file name.

## 6. Fix (`--fix`)

Apply the fix of each high-confidence finding with the edit tools, smallest change first. Report every finding as `fixed`, `skipped` (with why), or `no_change_needed`. Then start one subagent to audit the changed hunks for mistakes the fixes introduced, and fix what it confirms.

## 7. Post (`--comment`)

Post exactly one review with `gh api repos/{owner}/{repo}/pulls/{n}/reviews --method POST --input <file>`, written to a temporary JSON file: `commit_id` (the head commit), `event`, a short `body` with the verdict, and `comments` for the high-confidence Critical and Suggestion findings only, each with `path`, `line`, `side: "RIGHT"`, and a body starting with `**[Critical]**` or `**[Suggestion]**`. When the fix is a single local edit, add a ```suggestion block. End the review body with `Reviewed with Diffra (<model>)`.

- Never post single comments one by one, and never post a test review.
- Use `COMMENT` instead of `APPROVE` or `REQUEST_CHANGES` on the user's own pull request, and instead of `APPROVE` when CI is failing or pending (`gh pr checks <n>`).
- Comment only on lines in the diff.

## 8. Finish

Remove temporary files you created. End with exactly one line: `Review complete: <target> — <verdict or "no verdict">`.
