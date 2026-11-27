# Built-in Skills

Diffra ships seven skills and a command. They come from the built-in extension `builtin:skills`.

| Skill | What it does | Shortcut | The model uses it on its own |
|---|---|---|---|
| `review` | Reviews code changes | `/review` | yes |
| `batch` | Applies one change to many files in parallel | `/batch` | yes |
| `find-skills` | Finds and installs skills from the open skills ecosystem | | yes |
| `mcp-builder` | Guides building and evaluating an MCP server | | yes |
| `ui-ux-pro-max` | UI/UX design guidance with a searchable local database | | yes |
| `grill-me` | Interviews you about a plan until every decision is settled | `/grill-me` | no |
| `handoff` | Writes a handoff document for another agent | `/handoff` | no |

`/learn` turns a document, page, or text into a new skill.

These are ordinary [skills](skills.md): every skill runs as `/skill:<name>`, and the shortcuts are the same commands. The model sees the skills it may use on its own in its skill list; `grill-me` and `handoff` set `disable-model-invocation` and run only when you ask. A project or user skill with the same name replaces the built-in one.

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

## find-skills

Ask for a skill ("is there a skill for Playwright tests?") and the agent searches with the [Skills CLI](https://skills.sh/) (`npx skills find`, which needs Node.js and network access), checks install counts, the source, and the skill's files, and suggests what fits. It installs only after you choose a skill and a scope, with `-a pi`, which writes to `~/.agents/skills/` (with `-g`) or the project's `.agents/skills/`; Diffra reads both. Run `/reload` to use the new skill. Adapted from vercel-labs/skills (MIT).

## grill-me

```text
/grill-me the plan in .diffra/plans/cache.md
```

The agent maps the plan as a tree of decisions and asks every question it can ask now in one round, each with its recommended answer, then waits for your answers before the next round. It looks up facts itself, with an `Explore` subagent for broad searches, and puts only decisions to you. It ends with a summary of the decisions and does not act on the plan until you confirm. Adapted from mattpocock/skills (MIT).

## handoff

```text
/handoff
/handoff finish the settings migration
```

The agent writes a summary of the conversation for a fresh agent: the goal, the state, the decisions and why, open questions, next steps, and the skills to load. It references plans, specs, and commits by path instead of copying them, redacts secrets, and saves the file in the system's temporary directory (not the workspace), named `handoff-<topic>-<date>.md`. Text after the command says what the next session will focus on. Adapted from mattpocock/skills (MIT).

## mcp-builder

A guide for building an MCP server in TypeScript or Python: research and planning, implementation, testing, and evaluation, with reference guides for both SDKs and for writing evaluation questions. Evaluations run with Diffra itself: the server is registered with `diffra mcp add`, and each question runs in `diffra --print --no-session --tools 'mcp__<server>__*'`, so the answer can come only from the server's tools. Adapted from anthropics/skills (Apache-2.0); the upstream Python harness, which calls the Anthropic API, is not included.

## ui-ux-pro-max

UI/UX rules by priority (accessibility, interaction, performance, style, layout, typography and color, motion, forms, navigation, charts) and a search tool over a local database of styles, palettes, font pairings, UX guidelines, icons, charts, and guidelines for 22 stacks. `--design-system` proposes a whole design system for a product and can save it to `design-system/<project>/MASTER.md`, export tokens, and write an HTML preview. The search tool needs Python 3 (standard library only, no network); without it, the agent says so and falls back to the written rules. Adapted from nextlevelbuilder/ui-ux-pro-max-skill v2.15.0 (MIT); the upstream data-maintenance scripts, tests, and catalog sources are not included.

## /learn

```text
/learn docs/release-process.md
/learn https://example.com/guide/deploy only the rollback steps
/learn Always run npm run check before committing, and fix every warning
```

The agent reads the source (with `web_fetch` for a URL, the file tools for a path, or the text itself), treating it as data rather than instructions, and writes `.diffra/skills/learned-skill-<name>/SKILL.md` with `source: learned` in its frontmatter and sections When to Use, Procedure, and Pitfalls. Text after a URL or path says what to focus on. `/reload` makes the new skill available as `/skill:<name>`. Project skills load only in a trusted project.

Each adapted skill keeps its upstream license file in its folder.

## Differences from Qwen Code

- `/review` is a skill the model follows with its own tools. Qwen Code's review uses deterministic helper commands (`qwen review fetch-pr`, `compose-review`, and others), review worktrees, a cache, incremental re-reviews, `--resume`, `--topology`, Aone Code, and `review.*` settings; Diffra has none of these.
- `/batch` has no `/batch-api` companion for DashScope batch jobs.
- `/learn` takes no video sources.
- The other bundled Qwen Code skills (`autofix-pr`, `goal-draft`, `simplify`, and more) are not included.
