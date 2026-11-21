# Schedule Prompts and Loops

Diffra can run a prompt later or repeatedly while a session is open: `/loop` runs a prompt now and again on an interval or at the model's pace, and the model can schedule prompts itself, such as a reminder in 20 minutes. Scheduled tasks come from the built-in extension `builtin:cron` and are on by default.

Everything is session-only: nothing is written to disk, and quitting Diffra, `/new`, `/resume`, `/fork`, and `/reload` cancel all jobs. On quit Diffra prints what it cancelled.

## /loop

| Command | Does |
|---|---|
| `/loop 5m check the build` | Run `check the build` now and every 5 minutes |
| `/loop check the PR every 30m` | The same, with the interval at the end (`every 5 minutes`, `every 2 hours` also work) |
| `/loop check the deploy` | Run the prompt now; the model decides whether and when to check again |
| `/loop` | An autonomous loop: keep the work of this conversation moving, at the model's pace |
| `/loop 30m` | An autonomous loop every 30 minutes |
| `/loop work through loop.md` | Work the task list in `loop.md` on each tick (with an interval: on each fire) |
| `/loop list` | List the jobs and the pending wakeup |
| `/loop clear` | Cancel all of them |

The prompt can be a slash command: `/loop 10m /review` runs `/review` every 10 minutes. `every` counts as an interval only when a time follows it: `/loop check every PR` has none.

### Intervals

Intervals become cron schedules that repeat evenly:

| Interval | Schedule |
|---|---|
| `Ns` | Rounded up to whole minutes |
| `Nm`, under 60 | `*/N * * * *` |
| `Nm`, 60 or more, and `Nh` | `0 */H * * *` with H dividing 24 |
| `1d` | `0 0 * * *`, midnight |
| `Nd` | `0 0 */N * *`: midnight on days 1, 1+N, 1+2N, … of each month |

An interval that does not divide the hour or day evenly, such as `7m` or `90m`, is rounded to the nearest one that does (`6m`, `2h`), and Diffra says so. `Nd` restarts each month, so the gap across a month boundary can be shorter; Diffra says that too. Day intervals over 30 are refused.

### Self-paced and autonomous loops

Without an interval, the model runs the prompt and, before ending its turn, calls `loop_wakeup` if another check is useful, with a delay of 60 to 3600 seconds. It leaves the call out when the task is complete, blocked, or there is nothing useful to check, which ends the loop. One wakeup is pending at a time, a chain of wakeups may run for 24 hours, and interrupting a turn with Escape cancels the pending wakeup.

A bare `/loop` asks the model to continue what the conversation already established (unfinished work, an open pull request's CI and review threads) without starting new work or doing anything irreversible it was not authorized to do, and to say in one sentence when there is nothing to do. The full guidance goes with the first tick and after a compaction; later ticks get a short reminder.

### loop.md

A loop over `loop.md` reads `.diffra/loop.md` in the project (only in a trusted project), else `loop.md` in the agent directory, at every tick, up to 25,000 bytes. The model gets the whole list on the first tick and whenever the file changes, and a reminder otherwise. When the file is missing, the tick runs as an autonomous one.

## Tools

| Tool | Does |
|---|---|
| `cron_create` | Schedule `prompt` on a 5-field `cron` expression; `recurring: false` fires once. `durable: true` is refused: jobs cannot outlive the session |
| `cron_list` | List jobs and the pending wakeup: `id — schedule (type) [session-only]: prompt` |
| `cron_delete` | Cancel a job or the wakeup by `id` |
| `loop_wakeup` | Set the next tick of a self-paced loop: `delaySeconds`, `prompt` (usually `/loop …`), `reason` |

At most 50 jobs. A recurring job expires 7 days after it was created: it fires one last time, then is deleted.

## When prompts run

Due prompts run only while Diffra is idle, each as its own turn, one after another; a busy session runs them after the current turn. The transcript shows `Cron: <prompt>` or `Loop: <prompt>`. A job never fires in the minute it was created, and a slot fires once however late: after a sleeping laptop wakes, a job fires once, not once per missed slot.

To spread load, a recurring job fires a fixed delay after its slot, up to 10% of its period and at most 15 minutes; a one-shot set for :00 or :30 fires up to 90 seconds early.

## Time zones and daylight saving time

Cron expressions use the local time zone of the Diffra process (`TZ` changes it). There is no per-job time zone and no UTC option.

When daylight saving time starts, the skipped wall times do not exist that day: a job at `30 2 * * *` in a zone that jumps from 02:00 to 03:00 does not fire that day and fires at 02:30 the next day. When it ends, the repeated hour happens twice and a job in it fires twice: `30 1 * * *` fires at 01:30 before and again at 01:30 after the clocks go back. Jobs with a minute or hour step keep their wall-clock schedule across the change.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `experimental.cron` | `true` | Scheduled tasks; `false` removes the tools and `/loop` (read at session start) |
| `experimental.cronRecurringMaxAgeDays` | `7` | Days until a recurring job expires; `0` for never |

`DIFFRA_DISABLE_CRON=1` turns scheduled tasks off, and `DIFFRA_CRON_MAX_AGE_DAYS` overrides the expiry.

## Differences from Qwen Code

- `/loop` is a command, not a bundled skill: Diffra parses the interval and creates the job itself instead of asking the model to call `cron_create`, so the model only runs the prompt. Self-paced and autonomous loops still let the model decide with `loop_wakeup`.
- There are no durable jobs: Qwen Code supports them only with its daemon, and `durable: true` is refused in standalone sessions there too.
- There is no `gate` (a shell command that decides whether a fire runs) and no `sessionMode`.
- A busy session queues due prompts after the current turn; they are never dropped.
- Jobs end with the session, including `/new`, `/resume`, and `/fork`, not only with the process.
