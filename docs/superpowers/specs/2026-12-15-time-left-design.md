# Time left on the Agents tab: design

## Intent

The Agents tab says how long a whole task still takes, not only its current step: for a bug fix, finding the cause, planning and fixing together. The user approved this design in chat ("Build it").

## Goals

- A range that covers the whole task, updated as the agent works and learns, with a short reason when it changes a lot.
- It works from the first run and improves with each run on this computer.
- In orchestrator mode, where one task is many runs, it stands on the story's heading, with a total for the epic in the tab bar.

## Non-goals

- No promise: it is a guess, and the range shows how wide a guess.
- No extra model calls. The agents already call `report_step`.
- No time for waiting on the user (approval, merging a PR, a stuck story).

## Approaches

1. **Ask the agent for minutes.** Simple, but models judge their own speed badly.
2. **The average of past runs.** Real times, but a new install has none, and tasks differ a lot.
3. **Both (chosen by the user).** The agent says how much work is left, in its own turns. pstack turns that into time by the run's measured pace, and corrects it by how far off earlier estimates were.

## One run

- `report_step` takes `turns_left_min`, `turns_left_max` and `estimate_note`. The range is for the whole task, up to the final report.
- Pace: the run's middle turn, so one long wait for a helper or a test run does not change it. The pace of earlier runs of the same kind and model counts as 5 turns. Without earlier runs it needs 3 turns.
- Correction: the median of actual divided by estimated time, long waits included, over the last 20 runs, once there are 3, kept between 1/4 and 8. Until then, the high end of a run with several long turns expects more of them.
- Between reports the time counts down, by one usual turn at most while a turn lasts. With a correction, which has the long turns in it, the time itself counts down. More than a turn or 5 minutes past its end, it reads "taking longer than expected". The range never exceeds the run's turn limit.
- A continued or follow-up run is not kept: it is only part of a run.
- An agent that gives no range gets the middle half of earlier runs of the same kind, once there are 3. With neither, "estimating…" for 10 turns, then nothing.
- `↑ reason` or `↓ reason` shows when the expected total moved by more than a quarter.

## A story and an epic

- A step takes the median time of earlier runs of that step, or of any step while that step has none. With no earlier run at all nothing is shown.
- Low end: each remaining step passes the first time. High end: each remaining review, check or proof fails once and its fix runs.
- The running step uses its run's own estimate. The median pause between two runs of a story (tests, the orchestrator) is added for each step, once there are 3. A pause over 15 minutes was the user's and is not kept.
- The epic total puts the stories in their order, by their dependencies and `maxParallelStories`, then adds the curator. While the plan awaits approval it reads "after approval".

## The history

`~/.pi/agent/pstack/timings.jsonl`, one line per finished run or pause: the step, agent or pstack playbook name, the model, turns, milliseconds and the estimate's error. No task text, paths or repository names. Only runs that finished count. A start that finds more than 1,000 lines trims it to the last 500.
