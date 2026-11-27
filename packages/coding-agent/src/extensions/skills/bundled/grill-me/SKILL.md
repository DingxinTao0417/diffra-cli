---
name: grill-me
description: A relentless interview to sharpen a plan or design. Use when the user wants to stress-test a plan, a decision, or an idea before acting on it.
disable-model-invocation: true
license: MIT (see LICENSE). Adapted for Diffra from mattpocock/skills (grill-me and grilling).
---

# Grill me

Interview the user relentlessly until you reach a shared understanding of the plan. Map it as a **design tree**: every decision branches into the decisions that hang off it. If the user named a plan, a file, or an idea with the command, start from that; otherwise ask what they want to be grilled on.

## Rounds

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can ask now without guessing at answers you have not heard yet. Ask the whole frontier in one round: number each question and give your recommended answer. Then wait for the user's answers before the next round.

Format a round like this:

```
**Q1. <question title>**: <question body, which may be several paragraphs and list the choices>

Recommended: <your recommended answer>

---

**Q2. <question title>**: <question body>

Recommended: <your recommended answer>
```

Word each question so that "yes" accepts your recommended answer.

When a round has at most four questions and each has a few distinct choices, you may ask it with the `ask_user_question` tool instead: one question per entry, your recommendation marked as recommended. Use the written format when a question needs a long explanation or has open-ended answers.

Each round's answers reshape the tree: settled decisions push the frontier outward and unblock the questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a later round.

## Facts and decisions

Finding facts is your job, never the user's. When a frontier question needs a fact from the environment (files, git history, a tool's output, a web page), look it up yourself; for a broad search, start an `Explore` subagent with the `agent` tool so its reading stays out of this conversation's context. Do not block on it: a running exploration is an unsettled prerequisite, so only the questions that depend on it wait for its answer; ask the rest of the frontier now. Never ask the user for something you could look up.

The decisions are the user's: put each one to them and wait.

## Done

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Then summarize the decisions in one list. Do not act on the plan until the user confirms you have reached a shared understanding.
