# Subagent resume and refresh — design

Status: draft for approval. Builds on the `orchestrator` branch after the OS isolation work lands.

## Intent

The user runs several Pi sessions at once (through herdr) and restarts the computer, adds skills, and edits agent files while work is in flight. Copilot CLI has `/resume` to pick a session back up. The user wants the same for pstack, plus a refresh that loads new context without starting over.

Pi already covers the main session:

- `pi --continue`, `pi --resume` and `/resume` reopen a saved conversation.
- `/reload` reloads skills, extensions, prompt templates, keybindings, themes and context files such as AGENTS.md.

pstack already covers the epic: after a restart, `sessionStart` reloads the active epic and redoes the test runs, checks and PRs that were due.

The gap is the subagents. `runner.ts` starts each one with `--no-session`, so its conversation is never saved. After a restart, `recoverAfterRestart` clears every story's `running` list and nothing tells the user which agents were lost. Subagents started from the user's own session are not recorded anywhere. A running subagent also keeps the skills and agent file it started with until it ends, whatever `/reload` does to the main session.

## Goals

1. Every subagent the main Pi process starts has its conversation saved to a file pstack chooses. Helpers that a subagent starts for itself are covered through their parent (section 6).
2. After a restart, pstack lists the subagents that were cut off and continues the ones the user picks, from their saved conversation, in the same worktree.
3. `/reload` also refreshes running subagents: each one is stopped at its next safe break and continued from its saved conversation, so it starts with the current skills, agent file and context files.

## Non-goals

- Resuming the main session. Pi's `/resume` and `--continue` do that.
- Applying a new Pi version, extension or package list to running subagents in a container. Those change the image, so they apply when the user next starts Pi.
- Bringing the user's uncommitted host edits (an AGENTS.md change, say) into a story worktree that already exists. Refresh reloads what the subagent can already see.
- Sending messages to a running subagent, or keeping subagents alive as long-lived processes (approach 2 below).

## Anti-goals

- Stopping a subagent in the middle of a tool step: half an edit, half a test run.
- Continuing a subagent that another live Pi window still owns. Several Pi sessions on one repo is the normal case under herdr.
- Two copies of one run working at once.
- Continuing anything without the user's yes after a restart.
- A session file reaching git, or an agent being able to rewrite the record pstack decides from.

## Constraints

- No live Pi run without the user's explicit go for that run, and then only on Haiku 4.5 (`--model anthropic/claude-haiku-4-5 --thinking off`). Unit tests use a fake `pi` that prints JSON events and writes a session file.
- The work builds on the isolation branch: `runner.ts` runs subagents through the `Sandbox` layer, and in isolated mode each agent is an `<engine> exec` into one container per Pi session. This design changes the arguments and the lifecycle around that, not the boundary.
- Session files hold tool output and may hold sensitive text. They stay out of git (`.pi/pstack/` is already excluded), are never printed whole, and in isolated mode never leave the container's volume.
- Pi agents never merge PRs. Nothing here touches the PR path.

## Approaches

1. **Stop and continue (chosen).** Each subagent saves its conversation with `--session <file>`. Refresh stops it at the next safe break and starts it again with the same file and a short note. Restart resume is the same "continue from the file" step, so both goals use one mechanism. Cost: a new process per refresh (about a second) and the model re-reads the conversation.
2. **Long-lived subagents (RPC mode).** Subagents run as `pi --mode rpc` and take commands on stdin, so a refresh could pause and reload in place. Cleanest pause, and it would allow messaging subagents later. Rejected for now: it rewrites the start, watch and stop code the isolation work has just rebuilt, and restart resume still needs approach 1's saved file.
3. **The subagent reloads itself.** pstack's own extension inside the subagent sees a refresh signal between turns and calls `ctx.reload()`. No restart. Rejected: it rests on unconfirmed Pi behaviour (whether reload works in print mode, and whether `--append-system-prompt` files are read again), and it does nothing for restarts.

The user picked approach 1.

## Design

### 1. Saved sessions

`runner.ts` replaces `--no-session` with `--session <file>`. pstack names the file `<run id>.jsonl` in a sessions folder:

- **Host mode** (no isolation): `<main checkout>/.pi/pstack/sessions/`.
- **Isolated mode:** a fixed folder in the repo's named volume, such as `/pstack/sessions/`. The volume outlives the container, so the file survives a restart. The host only passes the path; it never reads or runs the file.

A session file is deleted with its run's record (section 2). (My call.)

### 2. The run record

pstack keeps one record per subagent run in `<main checkout>/.pi/pstack/runs.json`, written only by the host:

- run id, agent, label, model and thinking;
- worktree or cwd, branch;
- epic, story and step, for a role started by an epic;
- for any other run, the main conversation that started it (its Pi session id);
- the session file path;
- owner: the Pi process that started it (an instance id and its pid);
- state: `running`, `finished`, `cut-off` or `dismissed`;
- start time, last activity time, and the last tool step in one line (the same text the dashboard shows);
- `bringBackPending`, for an own container run that has ended and whose work has not reached the host yet.

The run keeps its id when it is continued, so the epic's `running` lists, the dashboard and the record agree.

Under host mode an own-session subagent works in the user's checkout and could edit this file. So pstack treats what it reads back as data: a session path outside the sessions folder, an unknown agent, or an unknown epic or story drops the entry with a warning. (My call.)

Retention: a `finished` or `dismissed` entry and its session file are deleted 7 days after it ends; an epic role's are kept until the epic is done. (My call; the builder may pick a different period.) An entry with `bringBackPending` is never deleted, nor its tree in the volume: that tree holds the only copy of the work.

### 3. Who owns a run

Each Pi process gets an instance id at startup and refreshes a small heartbeat file, `.pi/pstack/owners/<instance>.json` (pid and time), every 30 seconds. A `running` entry is **cut off** when its owner's heartbeat is older than 2 minutes or its pid is gone. pid alone is not enough because Windows reuses pids. A run owned by another live Pi window is never listed or touched. (My call on the intervals.)

### 4. Resume after a restart

At `session_start` with reason `startup` or `resume`, the main session (not a subagent) looks for cut-off runs in its repo that it may offer:

- epic roles, when this window drives the epic (section 8);
- other runs only when the conversation that started them is the one now open, after `pi --continue` or `/resume`. Their report goes back into that conversation as a background run's report does today. A new, unrelated conversation is never handed a subagent it did not start. (My call.) The startup offer waits for the sandbox choice, so it looks at which conversation is open when it is made, not when Pi started.

If there are any, it shows them:

```
pstack: 3 subagents were cut off when Pi stopped

  [x] implement  story "login-form"   epic auth   2 h ago   last: bash npm test
  [x] review     story "login-form"   epic auth   2 h ago   last: read src/form.ts
  [ ] explorer   "find the retry code"            3 d ago   last: grep retry

Continue the checked ones?   (Enter: continue · d: dismiss · Esc: later)
```

- **Continue** starts the run again through the same runner path, with its saved session, same run id, same model, same environment (`PSTACK_STAGE`, `PSTACK_RESULT` and the credential rule for its step kind), and this prompt: "You were interrupted by a restart at <time>. Your earlier work is in this conversation and in <worktree>. Check `git status` there before you continue, then carry on." The state goes back to `running` under the new owner. A continue that fails after that puts the record back to `cut-off`, so it can be dismissed or offered again in the same window.
- **Dismiss** marks it `dismissed`, after checking under the lock that it is still cut off; if another window took it meanwhile, nothing is applied. An own container run's edits are then brought back to the checkout. For an epic role this does what the restart does today: the story's `running` entry is cleared and the orchestrator spawns a fresh role through its normal flow.
- **Later** leaves it `cut-off`. A `pstack resume` command shows the list again at any time. An epic story with a cut-off role waits: the epic's next-steps text says "waiting on your choice for the cut-off <role> on <story>: run pstack resume", and the orchestrator cannot spawn that step until the user decides. This needs a new waiting condition in `epic.ts`.

Without a UI (headless or print mode), and in auto mode (`/auto on`), pstack never continues anything: epic roles are dismissed as today, so the epic keeps moving, and other runs stay `cut-off` until their conversation is next opened with a UI. (My call: continuing needs a yes; dismissing is what happens today.)

**Rubber ducks are dismiss-only after a restart.** pstack keeps in memory which duck backs which question, and that link is gone after a restart, so a continued duck could not finish its job. Dismissing it lets the orchestrator ask the question again through its normal flow. (My call. A refresh, unlike a restart, keeps the link, so ducks are refreshed like other runs.)

**A quit is not a result.** When Pi quits, the role runs it stops have no result: the epic keeps them in `running`, and neither a round nor a "no result" is counted for them. An offer still under way when Pi quits asks, dismisses and continues nothing more; the next start offers those runs.

**Epic changes.** `recoverAfterRestart` no longer drops the ids from `running`. It marks them cut off, and the story waits on the user's choice for those runs. `resumeAfterRestart` still redoes due test runs, checks and PRs, unchanged. A run whose story has moved past its step since (this should not happen, but the record is data) is offered only as dismiss. Dropping a story clears its cut-off runs, so nothing waits on the user for them.

**Where a continued role works.** A story's role works in the story's own worktree and branch from the epic, whatever its record says. Only an epic-level role uses its record's folder, after checking that it is inside this repo's main checkout or one of its linked worktrees.

**Unfinished bring-backs.** An own container run's work is brought to the host after the run ends, so Pi can quit in between. `bringBackPending` is set with the end state and cleared only once the work is back. At the next start, in a container session and in the conversation that started the run, pstack takes each such run whose owner is gone, checks its recorded checkout, worktree and branch like any other data, brings the work back, and shows the result like a background report. If that fails, the flag stays, the user is told, and the next start or `/resume-agents` tries again. Work that applied with conflicts, or that was refused and kept in the host's repo, has reached the host and is not tried again.

**What cannot be read is not stale.** While `runs.json`, a role file or an epic's `state.json` cannot be read, the runs it would speak for keep their state: none is dismissed, pruned or offered until it reads again.

**Isolated mode.** Continuing starts the session's container if it is not up. If the repo volume or the worktree in it is gone, the run cannot continue: pstack says so and offers dismiss.

### 5. Refresh

The trigger is Pi's own `/reload`. pstack's core survives a reload today, and its `session_start` handler sees reason `reload`. pstack also registers a `pstack refresh` command that calls `ctx.reload()`, for users who look for a refresh by name.

On reload, for each run in `running` state that this Pi process owns:

1. pstack marks it `refresh pending`, and the dashboard shows that next to the run.
2. When the run's JSON stream emits its next `turn_end` (one assistant reply and all of its tool calls finished), pstack stops it with the normal stop path. Nothing is mid-tool at that point. At most an in-flight model call is lost, and it is not in the session yet.
3. pstack continues it with the same session file and run id, and the prompt: "Your skills, agent instructions or project context were updated. Carry on from where you were."
4. If the run ends (`agent_settled`) before its next `turn_end`, there is nothing to do.

A run waiting on a long tool step, such as a 10-minute test run, is refreshed when that step ends. There is no timeout: the user chose to wait for a safe break. The user can still stop a run by hand as today.

Helpers the main session starts and the rubber ducks are subagents too and get the same treatment.

pstack tells the user once: "Refreshing 2 subagents at their next safe break." If the reload also changed something the container image holds (Pi version, an extension, the package list), it adds: "Extension and Pi changes apply after you restart Pi."

### 6. What a refreshed subagent can see (isolated mode)

A new process inside the container reads skills, the agent file and context files fresh, but only from what is mounted. The isolation design mounts the role files, pstack's own skills and the lessons file read-only. This design adds the user's skill folders, read-only, at fixed paths: `~/.pi/agent/skills/` and the skill folders of packages listed in `~/.pi/agent/settings.json`. New skills then reach running containers on refresh. The isolation probe still runs over every mount, so a credential left in a skill folder fails it. (My call. It widens the isolation design's mount list, so the isolation design gets a line for it.)

Context files come from the story's worktree in the volume, so a refresh picks up what the agent itself committed or fetched, not the user's host edits (non-goal).

### 7. Helpers a subagent starts

A role can start its own helper with the `task` tool. That helper is started by the role's Pi process, not the main one: it has its own ids, runs in the foreground inside the role's tool call, and in isolated mode runs inside the container, where it cannot write the host's `runs.json`. So these nested helpers keep `--no-session`, get no record and are never listed. (My call.)

- **Refresh** reaches them through their parent: the parent's `turn_end` comes only after its `task` call returns, so the parent is stopped after the helper ends, and the helper's next start reads fresh context.
- **After a restart** the parent is continued and its unfinished `task` call shows as interrupted, so it can start a new helper. To verify against Pi before building: how a continued session treats a tool call that has no result.

### 8. Several Pi windows

Each window owns its own runs (section 3). A refresh in one window refreshes only that window's subagents. Resume after a restart lists only runs whose owner is gone, so two windows opening at once could both list the same cut-off run. The first to continue it claims it: the record update checks the state is still `cut-off` and writes the new owner in one step under a lock file. The second sees it is taken. (My call.)

**One window drives an epic.** Today every window loads the epic's `state.json` into its own copy, so a second window opening on the same repo redoes due test runs, checks and PRs alongside the first, and saves over its state. Under herdr that is the normal case, so this design gives the epic an owner too, using the same instance id and heartbeat:

- Only the owning window runs `resumeAfterRestart`, spawns and continues roles, records results and saves the epic.
- Other windows show the epic on the dashboard, read-only, and refuse epic commands with "epic <name> is driven by another Pi window".
- When the owner's heartbeat goes stale, the next window to start claims the epic under the same lock. A window that could not get the lock at startup does not drive the epic, and takes it over, with its cut-off roles, at its next claim.

(My call. This gap exists today, but this design is where several windows on one repo become routine.)

### 9. herdr: show when pstack waits on the user

(Added at the user's request after approval; revised after reading herdr 0.9.5's Pi integration, version 9.) The user runs Pi inside herdr, which shows each pane as working, idle or blocked. herdr's Pi extension (`~/.pi/agent/extensions/herdr-agent-state.ts`) reports working on `agent_start` and idle on `agent_settled`, and reports blocked only while some extension has emitted `herdr:blocked` with `{ active: true, label }` on Pi's shared event bus (`pi.events`); each `{ active: false }` undoes one. It does not listen to `ui_prompt_start`, and Pi does not emit `herdr:blocked` itself. So today a rubber-duck question shows as working, and an epic waiting for `/approve` shows as idle.

- pstack forwards Pi's own `ui_prompt_start` and `ui_prompt_end` to `herdr:blocked`, so every question box in the main session (rubber-duck questions, the curator's confirm, the orchestrator's confirm) shows as blocked while it is open.
- pstack works out one "waiting on you" line from the epic's state, or none: waiting for `/approve`, a story stuck for `/story`, a cut-off subagent left for later (`/resume-agents`). While there is a line, pstack holds one `herdr:blocked` with that line as its label; when the line changes it releases the old one and holds the new one.
- After `/reload` herdr's extension starts again with nothing held, so pstack re-emits what it holds on `session_start` with reason `reload`.
- It only emits events; it never runs herdr or talks to its socket, so it costs nothing outside herdr and cannot take over herdr's own reporting. Subagents never emit.

### 10. Follow-up messages to a finished subagent

(Added at the user's request, from Prime Agent's retained subagents.) Today a subagent's report comes back and its conversation is lost. Once every run is saved (section 1), the main session can send a finished subagent a follow-up ("a6, also check the error path") and it answers with its whole context, instead of briefing a new one from scratch.

- The `task` tool takes `followUp: "<id>"` with `prompt` as the message. It continues that run with the same id, model, read-only setting and environment, and the answer comes back like any background report.
- Only the conversation's own finished runs: `kind` own, `origin` equal to the current session id, state `finished`. Epic roles are driven by the epic, ducks answer once, and a running or cut-off run has its own path. (My call.)
- It refuses with a reason when the session file or worktree is gone, or the run is running, cut off, dismissed or pruned. A run whose work is still coming back (`bringBackPending`, with a live owner) counts as running. One follow-up at a time per run, claimed under the lock.

### 11. Undoable curator edits

(Added at the user's request, from Prime Agent's reversible refinements.) The curator's accepted edits overwrite the user's role files in `~/.pi/agent/pstack/agents/` and leave no trace. A bad edit can only be found and reverted by hand.

- Every applied edit, whether accepted at once or applied later from the held list, writes one history entry first: id, time, role, file, the epic, the curator's reason, the full file before (or none when the user had no copy) and after.
- The curator may give a one-line `why` with each edit; it is optional, so older curator output still parses.
- `/curator-history` lists entries, newest first. `/curator-undo <id>` puts the file back as it was before that edit, or removes the user copy when there was none, so the packaged role applies again. Undo is itself an entry, so it can be undone.
- When the role file cannot be written or removed after the entry was saved, the entry is taken back out and the message says why, for an edit and for an undo. It stays only when the failed write did change the file, since it then holds the only copy of the earlier text.
- If the file changed after that edit, undo shows the difference and asks before overwriting; with no UI it refuses. (My call.)
- History lives in `~/.pi/agent/pstack/curator-history/`, one JSON file per entry, written atomically; the newest 100 are kept.
- Not taken: automatic tracking of whether an edit helped. Prime Agent records an outcome per refinement; pstack has no reliable signal for that yet.

## Testing

Unit tests with a fake `pi`:

- the runner passes `--session <sessions dir>/<id>.jsonl`, and never `--no-session`, in host and isolated mode;
- a `running` entry with a dead owner is cut off; with a live owner it is not; a stale heartbeat with a reused pid counts as dead;
- continue reuses the run id, the session file, the model and the step's environment and credential rule;
- refresh stops a run only after `turn_end`, never between `tool_execution_start` and `tool_execution_end`, and does nothing for a run that settles first;
- an epic story keeps its cut-off run ids; dismiss clears them and the orchestrator respawns;
- a tampered `runs.json` entry (a path outside the sessions folder, an unknown agent) is dropped with a warning;
- two claims on one cut-off run: one wins;
- an own-session run is listed only in the conversation that started it; ducks are offered dismiss only;
- with no UI or in auto mode, a cut-off epic role is dismissed and the story respawns; after "Later" the story waits and the next-steps text says why;
- a second window on the same repo neither redoes due effects nor saves the epic; it claims the epic once the owner's heartbeat is stale;
- nested helpers keep `--no-session` and get no record.

To verify against Pi before building on it: that a tool result is written to the session file before `turn_end` is emitted, so a stop at `turn_end` loses nothing. Read Pi's session writer first. A live check on Haiku needs the user's go.

## Left to the builder

- Exact command names and the list widget.
- Retention period, heartbeat interval and stale limit, within the spirit above.
- Where in `runner.ts` the safe-break watcher sits, and how it shares the stop path with the isolation `Sandbox`.
