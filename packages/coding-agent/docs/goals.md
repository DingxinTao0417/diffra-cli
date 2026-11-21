# Work Toward a Goal

A Goal is an objective the agent keeps working on across turns, without you prompting each one. `/goal <objective>` sets it; after every turn Diffra starts the next one, until the agent proposes that the Goal is complete or blocked and an independent verifier accepts the proposal, or you pause or clear the Goal, or a budget, a failure, or three idle turns stop it. Goals come from the built-in extension `builtin:goals`.

```text
/goal make `npm test` pass without skipping tests
```

## Commands

| Command | Does |
|---|---|
| `/goal` | Show the Goal: status, turns, active time, tokens, objective, and the last reason |
| `/goal <objective>`, `/goal set <objective>` | Set a Goal. A Goal already set is replaced: new meters, new evidence |
| `/goal edit <objective>` | Change the objective. The evidence starts over and a spent budget gets a new window; a paused Goal stays paused |
| `/goal pause` | Pause an active Goal. The running turn finishes; no new one starts |
| `/goal resume` | Resume a paused, blocked, or usage-limited Goal |
| `/goal clear` | Remove the Goal (also `stop`, `off`, `reset`, `none`, `cancel`) |

A keyword counts as a command only on its own: `/goal pause the world` sets that objective. Line breaks in an objective become spaces. The objective is sent again on every turn, so keep it short, around 1,200 characters at most. `set`, `edit`, and `resume` need a trusted project (see `/trust`).

A good objective says what done looks like and what must not happen, for example: "All tests in `packages/api` pass with `npm test`; do not change test files."

## How a Goal runs

Each turn the runtime starts gets a continuation prompt: the objective as runtime data, the budget figures, the verifier's feedback on the last proposal, and rules for proving the work: re-run the decisive checks right before proposing, do not substitute an easier result, judge the previous turn, and treat completion as unproven. A message you send while a Goal is active runs as the next Goal turn; Diffra continues after it.

While a Goal is active the agent has two tools:

- `get_goal` reads the objective, status, budgets, and verifier feedback.
- `update_goal` proposes `complete` or `blocked`, with a reason. It only records the proposal; a ready proposal ends the turn. A `blocked` proposal names a `blockerKind`: `authority` (needs your permission or choice), `external` (needs an outside change), and `infeasible` (cannot be met as written) go to the verifier at once; `repeated`, the default, goes to the verifier only when the same blocker with the same reason is reported on three consecutive turns.

## The verifier

After a turn with a ready proposal, a separate model call judges it: the [`fastModel`](settings.md) when set, otherwise the session model, with no tools and a 2-minute limit. It reads a JSON request with the objective, the proposal, and the evidence of this Goal's turns, newest first: your messages, the agent's replies, and tool results, each capped at 8,000 bytes, up to 256,000 bytes in all. Each record says what it can prove:

| Kind | Records | Proves |
|---|---|---|
| `user_input` | Your messages | What you said, confirmed, or chose |
| `delivered_output` | The agent's replies | Only that the agent said it |
| `external_fact` | Results of tools the agent ran | Facts about the workspace and the world |
| `execution_output` | Results of `agent` and `codemode` | Nothing on their own: they can repeat the agent's claims |

Missing evidence means rejection. An accepted proposal makes the Goal `complete` or `blocked`; a rejected one keeps it active and its reason goes to the next turn as feedback. When the verifier fails or times out, the Goal pauses.

## Budgets

| Setting | Default | Range |
|---|---|---|
| `goals.tokenBudget` | 30,000,000 tokens | 1 to 300,000,000; `-1` for none |
| `goals.maxTurns` | none | 1 to 10,000; `-1` for none |
| `goals.maxActiveMinutes` | none | 1 to 10,080 (one week); `-1` for none |

Tokens count every model call of the Goal's turns (each with its full context), foreground subagents, and verifier checks. Turns count finished Goal turns, including yours. Active time runs while the Goal is active, between turns too; paused time and time while Diffra is closed do not count. A new Goal arms the budgets of the settings; `/goal` refuses to start with an invalid setting.

When a budget is spent, the Goal gets one last turn to write a hand-off (what was done, what remains, the next step), then stops as `usage limited`. `/goal resume` gives the spent budget another window ahead of what was used; the meters never reset.

## When a Goal pauses

| Reason |
|---|
| You pressed Escape during a Goal turn |
| `/goal pause` |
| Three runtime turns in a row ran no tool besides `get_goal` and `update_goal` and proposed nothing |
| A turn ended with a model error, or the verifier could not judge |
| The objective and proposal leave the verifier no room for evidence |
| Diffra closed during a Goal turn or check |
| A print-mode run ended while the Goal was still active |

While a Goal is paused, your messages are ordinary conversation: the model is told not to continue the objective until you resume it.

## Status and sessions

The footer shows `◎ goal active`, `○ goal checking`, `! goal paused`, `✕ goal blocked`, or `! goal usage limited`, with the tokens spent and the active time. Every change of the Goal is recorded in the session and drawn as a card in the transcript, so a Goal survives `/resume`; an active one continues when the session opens again.

In print mode (`diffra -p "/goal ..."`), the command returns once the Goal stops, so one run drives the Goal to the end.

## Differences from Qwen Code

- The budgets are the `goals.tokenBudget`, `goals.maxTurns`, and `goals.maxActiveMinutes` settings instead of `model.goalTokenBudget`, `model.goalMaxTurns`, and `model.goalMaxActiveMinutes`. New values apply to the next Goal without a restart.
- `get_goal` and `update_goal` are declared to the model only while a Goal is active.
- There is no `propose_goal` tool, no `/goal-draft` skill, and no `goals.modelProposed` setting: only you set Goals.
- Results of tools a `codemode` script calls are not recorded separately, so they reach the verifier only as the script's `execution_output`.
- The session token limit and the Stop-hook cap do not pause a Goal: Diffra has no session token limit, and Stop hooks end their own loop.
