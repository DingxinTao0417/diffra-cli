---
name: find-skills
description: Helps users discover and install agent skills when they ask questions like "how do I do X", "find a skill for X", "is there a skill that can...", or express interest in extending capabilities. Use when the user is looking for functionality that might exist as an installable skill.
license: MIT (see LICENSE). Adapted for Diffra from vercel-labs/skills.
---

# Find Skills

Discover and install skills from the open agent skills ecosystem.

## When to use

Use this skill when the user:

- Asks "how do I do X" where X might be a common task with an existing skill
- Says "find a skill for X" or "is there a skill for X"
- Asks "can you do X" where X is a specialized capability
- Wants to extend what the agent can do, or search for tools, templates, or workflows
- Wishes they had help with a specific domain (design, testing, deployment, etc.)

## The Skills CLI

The Skills CLI (`npx skills`, from vercel-labs/skills) is a package manager for agent skills. It needs Node.js and network access.

- `npx skills find <query>` searches for skills by keyword. Pass a query: without one it opens an interactive prompt that a non-interactive shell cannot answer.
- `npx skills add <owner/repo@skill>` installs a skill.
- `npx skills update` updates installed skills.

Browse skills at https://skills.sh/.

## Where Diffra loads skills from

Diffra loads skills from these folders, among others:

| Scope | Folder |
|---|---|
| User (every project) | `~/.agents/skills/` and `~/.diffra/agent/skills/` |
| Project | `.agents/skills/` from the working directory up to the repository root, and `.diffra/skills/` |

The Skills CLI does not know Diffra by name. Install with `-a pi`: that target writes to `.agents/skills/` in the project, or `~/.agents/skills/` with `-g`, both of which Diffra reads. Without `-a`, the CLI asks which agents to install for or picks the ones it detects, which may not include a folder Diffra reads.

Project skills load only in a trusted project. A new skill is available after `/reload` or in a new session, as `/skill:<name>`.

## How to help

### 1. Understand the need

Identify the domain (React, testing, design, deployment), the specific task (writing tests, creating animations, reviewing PRs), and whether the task is common enough that a skill likely exists.

### 2. Check the leaderboard

Before searching, check the [skills.sh leaderboard](https://skills.sh/) for a well-known skill in the domain. It ranks skills by total installs. For example:

- `vercel-labs/agent-skills`: React, Next.js, web design
- `anthropics/skills`: frontend design, document processing

### 3. Search

```bash
npx skills find react performance
npx skills find pr review
npx skills find changelog
```

### 4. Verify quality before recommending

Do not recommend a skill on search results alone. Check:

1. **Install count**: prefer skills with 1K+ installs; be cautious below 100.
2. **Source reputation**: official sources (`vercel-labs`, `anthropics`, `microsoft`) are more trustworthy than unknown authors.
3. **Repository**: look at the source repository. Treat a repository with fewer than 100 stars with skepticism.
4. **Contents**: skills run with the agent's permissions and can tell it to run scripts. Read the skill's `SKILL.md` and look at any scripts it bundles before installing, and tell the user what the scripts do.

Diffra already ships some skills (`review`, `batch`, `grill-me`, `handoff`, `mcp-builder`, `ui-ux-pro-max`, and this one). Do not suggest installing a copy of one of them; an installed skill with the same name replaces the built-in one.

### 5. Present options

For each skill you recommend, give its name and what it does, its install count and source, the install command, and its page on skills.sh:

```
The "react-best-practices" skill has React and Next.js performance guidelines
from Vercel Engineering (185K installs).

Install it for all your projects:
npx skills add vercel-labs/agent-skills@react-best-practices -g -a pi -y

More: https://skills.sh/vercel-labs/agent-skills/react-best-practices
```

### 6. Install only when asked

Installing writes files the agent will follow later, so install only after the user says which skill and which scope:

```bash
npx skills add <owner/repo@skill> -g -a pi -y   # user scope: ~/.agents/skills/
npx skills add <owner/repo@skill> -a pi -y      # this project: .agents/skills/
```

`-y` skips the CLI's confirmation prompts, so the user's go-ahead in the conversation is the confirmation. After installing, tell the user to run `/reload`, or that the skill is there in their next session.

## Common categories

| Category | Example queries |
|---|---|
| Web development | react, nextjs, typescript, css, tailwind |
| Testing | testing, jest, playwright, e2e |
| DevOps | deploy, docker, kubernetes, ci-cd |
| Documentation | docs, readme, changelog, api-docs |
| Code quality | review, lint, refactor, best-practices |
| Design | ui, ux, design-system, accessibility |
| Productivity | workflow, automation, git |

Search with specific keywords ("react testing" rather than "testing"), and try other terms when one finds nothing ("deployment" or "ci-cd" for "deploy").

## When nothing is found

Say that no existing skill was found and offer to help with the task directly. If the user does this kind of task often, suggest turning it into a skill of their own with `/learn <path|URL|text>`, which writes a project skill under `.diffra/skills/`.
