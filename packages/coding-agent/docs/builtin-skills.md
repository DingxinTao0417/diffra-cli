# Review, Batch, and Learn

Diffra ships two skills and a command for common work: `/review` reviews code changes, `/batch` applies one change to many files in parallel, and `/learn` turns a document, page, or text into a new skill. They come from the built-in extension `builtin:skills`.

`review` and `batch` are ordinary [skills](skills.md): the model sees them in its skill list and can use them on its own, and `/review` and `/batch` are shortcuts for `/skill:review` and `/skill:batch`. A project or user skill with the same name replaces the built-in one.

## /review

```text
/review                       # local uncommitted changes
/review 123                   # pull request 123 (needs the gh CLI)
/review https://github.com/owner/repo/pull/123
/review src/parser.ts         # one file
/review 123 --comment         # post the review to the pull request
/review --fix                 # apply the fixes to your working tree
```

| Option | Meaning |
|---|---|
| `--effort low\|medium\|high` | `low`: one pass by the agent, unverified, no verdict. `medium` (default for local changes and files): parallel reviewer subagents. `high` (default for pull requests): more reviewers, a build-and-test reviewer, verification by fresh subagents, and a search for missed issues |
| `--severity-floor critical\|suggestion` | Leave out findings below this severity |
| `--comment` | Post one review with inline comments to the pull request, through `gh api`. Pull requests only; raises effort to `high` |
| `--fix` | Apply the fixes and report each finding as fixed, skipped, or no change needed. Local changes and files only |

Every finding has a file and line, a severity (Critical, Suggestion, or Nice to have), and a concrete failure scenario. Findings the code contradicts are dropped; unproven ones go to "Needs Human Review" and are never posted. The review applies `.diffra/review-rules.md`, `.github/copilot-instructions.md`, and the `## Code Review` section of `AGENTS.md`, taken from the base branch for a pull request. The report is saved under `.diffra/reviews/`.

Posting never approves or requests changes on your own pull request, and does not approve while CI is failing or pending.

## /batch

```text
/batch add the MIT license header src/**/*.ts
/batch convert callbacks to async/await lib/**/*.js
```

The agent finds the matching files (leaving out tests, generated and vendored directories, lock files, minified and binary files, and files over 500 KB), splits them into up to 5 chunks, and runs one `general-purpose` subagent per chunk in parallel. It reports every file as succeeded, failed, or skipped. It stops above 100 files and lists the files above 50. Ask for a dry run to see the plan first. All workers edit the same working tree.

## /learn

```text
/learn docs/release-process.md
/learn https://example.com/guide/deploy only the rollback steps
/learn Always run npm run check before committing, and fix every warning
```

The agent reads the source (with `web_fetch` for a URL, the file tools for a path, or the text itself), treating it as data rather than instructions, and writes `.diffra/skills/learned-skill-<name>/SKILL.md` with `source: learned` in its frontmatter and sections When to Use, Procedure, and Pitfalls. Text after a URL or path says what to focus on. `/reload` makes the new skill available as `/skill:<name>`. Project skills load only in a trusted project.

## Differences from Qwen Code

- `/review` is a skill the model follows with its own tools. Qwen Code's review uses deterministic helper commands (`qwen review fetch-pr`, `compose-review`, and others), review worktrees, a cache, incremental re-reviews, `--resume`, `--topology`, Aone Code, and `review.*` settings; Diffra has none of these.
- `/batch` has no `/batch-api` companion for DashScope batch jobs.
- `/learn` takes no video sources.
- The other bundled Qwen Code skills (`autofix-pr`, `goal-draft`, `simplify`, and more) are not included.
