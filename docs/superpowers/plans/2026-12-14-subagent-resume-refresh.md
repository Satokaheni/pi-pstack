# Subagent Resume and Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Save every subagent's conversation, offer to continue the ones a restart cut off, make `/reload` (and `/refresh`) restart running subagents at their next safe break with fresh skills and agent files, tell herdr when pstack is waiting on the user, let the main session send a finished subagent a follow-up, and make curator edits undoable.

**Architecture:** Two new modules hold the shared state on disk: `owners.ts` (which Pi window is alive, a file lock, and who drives an epic) and `runs.ts` (one host-written record per subagent run in `.pi/pstack/runs.json`). `runner.ts` gains saved sessions, ids that survive a restart, a journal hook that writes the record, continuing a run from its session, and a refresh that stops a run at `turn_end` and continues it in place. The orchestrator and `index.ts` wire these into restart, `/resume-agents`, `/refresh` and Pi's `/reload`.

**Tech Stack:** TypeScript run by jiti inside Pi 1.10, `node:test` with `node:assert/strict`, `npm test` (`node scripts/test.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-14-subagent-resume-refresh-design.md`

## Global Constraints

- **Run order:** this plan runs after the OS isolation plan (`docs/superpowers/plans/2026-12-14-agent-isolation.md`) is complete on the `orchestrator` branch. Names and line numbers here are as of commit 8dab0de, and isolation Tasks 9–14 still change `runner.ts`, `container.ts`, `orchestrator.ts` and `index.ts`. Before each task, find each named symbol again; if one was renamed or moved, use the new one and say so in the report.
- No live Pi run. Tests use the fakes in `test/wiring-helpers.ts` and fake processes; nothing launches `pi`, an engine or the network. A live check runs only with the user's explicit go, on `--model anthropic/claude-haiku-4-5 --thinking off`.
- Commit with `git -c user.email=7896387+Satokaheni@users.noreply.github.com commit`, ending the message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage files by path; never `git add -A`. Leave the line-ending changes in `agents/comment-sicko.md`, `agents/poteto-agent.md` and `agents/runtime-prover.md` alone. Never push.
- `npm test` must pass after every task. The type check has one known error (`TodoItem` in `index.ts`); no new ones.
- Values from the spec, exact:
  - heartbeat every `30_000` ms; an owner is stale after `120_000` ms;
  - finished or dismissed own-session records and their session files are deleted `7` days after they end; an epic role's when its epic is done;
  - host sessions folder `<main checkout>/.pi/pstack/sessions/`, file `<run id>.jsonl`; container sessions folder `/work/.pstack/sessions/` in the repo volume;
  - record file `<main checkout>/.pi/pstack/runs.json`; heartbeats `<main checkout>/.pi/pstack/owners/<instance>.json`.
- Exact text from the spec:
  - restart note: `You were interrupted by a restart at <time>. Your earlier work is in this conversation and in <worktree>. Check \`git status\` there before you continue, then carry on.`
  - refresh note: `Your skills, agent instructions or project context were updated. Carry on from where you were.`
  - refresh notice: `Refreshing <n> subagents at their next safe break.` and, when the image changed, ` Extension and Pi changes apply after you restart Pi.`
  - waiting text: `waiting on your choice for the cut-off <role> on <story>: run /resume-agents`
  - read-only epic refusal: `epic <name> is driven by another Pi window`
- herdr: pstack only emits `herdr:blocked` on `pi.events`; tests use a fake emit and never run herdr.
- **Container runs that bring work back as a patch** (isolation Task 13, final names as of commit 81fe9f5): a run the task tool starts in a container session has `SubagentRun.sandboxRunId` (`<task id>-<8 hex>`), works in `/work/runs/<sandboxRunId>`, and is brought back by the task tool's `bringBack` closure (in `index.ts`), which `reportOf` runs when the run ends and which calls `ContainerSandbox.finishInPlace(mainRoot, runId, start?)`. Your machine keeps the applied point in `refs/pstack/runs/<runId>` and a fetched result in `refs/pstack/unapplied/<runId>`; with no `start`, `finishInPlace` uses that ref, and a refused or failed apply leaves it where it was. `startInPlace` deletes both refs. So:
  - the run record stores `sandboxRunId`; resume never stores or passes the start commit (the ref on your machine already holds it);
  - continuing such a run (Tasks 4, 7, 12) reuses its `sandboxRunId` and worktree and never calls `startInPlace`;
  - only the run's real end brings work back: a refresh stop (Task 4) does not run `bringBack`, and a restart cut-off never ran it;
  - dismissing a cut-off own container run first runs `finishInPlace` for it, so its work comes back instead of waiting in the container to be pruned.
- Commands: `/resume-agents` shows the cut-off list; `/refresh` calls `ctx.reload()`. (Pi's own `/resume` and `/reload` are taken; neither name is.)

## Review Focus

1. **Pi quits while a refresh stop is in flight.** The record still says `running` under a dead owner, so the next start offers it as cut off, once. No second process. Test in Task 7.
2. **A saved session file is gone** (the user cleared `.pi/pstack/sessions/` or pruned the volume). Continue refuses with the reason and offers dismiss; it never starts a blank run under the old id. Test in Task 7.
3. **A heartbeat file is unreadable or half-written.** Heartbeats are written by temp file and rename, so a reader never sees half a file; an unreadable one counts as stale, and a live pid alone never makes an owner alive. Test in Task 1.
4. **Run ids repeat after a restart.** The manager counter restarts at `a1` today, which would collide with recorded ids and an epic's `running` lists. Ids are seeded from the record. Test in Task 3.
5. **A refresh lands on the final reply.** A `turn_end` with no tool results is the run's last reply, so it is not stopped and finishes normally; a run still launching is marked and stopped at its first `turn_end`. Test in Task 4.

---

### Task 1: Owners, heartbeats, the lock and epic ownership

**Files:**
- Create: `extensions/pstack/owners.ts`
- Test: `test/owners.test.ts`

**Interfaces:**
- Produces:
  - `HEARTBEAT_MS = 30_000`, `STALE_MS = 120_000`
  - `interface Owner { instance: string; pid: number }`
  - `newInstanceId(): string` (random, letters and digits)
  - `writeHeartbeat(mainRoot: string, owner: Owner, now?: number): void` — writes `owners/<instance>.json` `{ pid, at }` by temp file and rename
  - `startHeartbeat(mainRoot: string, owner: Owner): () => void` — writes now, then every `HEARTBEAT_MS` (timer `unref`ed); the returned stop clears the timer and deletes the file
  - `ownerAlive(mainRoot: string, owner: Owner, now: number, pidAlive: (pid: number) => boolean): boolean` — true only when the heartbeat is readable, its `pid` matches, its age is at most `STALE_MS`, and `pidAlive(pid)`
  - `pidAlive(pid: number): boolean` — `process.kill(pid, 0)`, false on throw
  - `withLock<T>(mainRoot: string, fn: () => T): T` — `.pi/pstack/runs.lock` created with `wx`; retry every 50 ms up to 5 s; a lock older than 30 s is removed and retried; always released
  - `claimEpic(mainRoot: string, slug: string, me: Owner, now: number, alive: (o: Owner) => boolean): boolean` — under `withLock`, reads `epics/<slug>/owner.json`; claims when absent, when it is `me`, or when `!alive(current)`; else false

- [ ] **Step 1: Write the failing tests** in `test/owners.test.ts`, on a temp main root:
  - `ownerAlive is false for a stale heartbeat even when the pid is alive` (heartbeat `at = now - 120_001`, `pidAlive = () => true` → false)
  - `ownerAlive is false when the heartbeat is unreadable` (write `{"pid":` to the file → false)
  - `ownerAlive is false when the pid is gone` (fresh heartbeat, `pidAlive = () => false` → false)
  - `ownerAlive is true for a fresh heartbeat and a live pid`
  - `startHeartbeat writes at once and its stop deletes the file`
  - `withLock removes a lock older than 30 s` and `withLock releases the lock when fn throws`
  - `claimEpic: a second live window is refused; it claims once the first is stale`
- [ ] **Step 2:** Run `npm test` and see the new tests fail (module missing).
- [ ] **Step 3:** Implement `owners.ts` with the signatures above. Use the same retrying rename as `saveEpic` in `store.ts`; export that helper from `store.ts` as `writeJsonAtomic(file: string, value: unknown): void` and use it in both.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit `owners.ts`, `store.ts`, `test/owners.test.ts`: "Owners: heartbeats, a lock and epic ownership".

### Task 2: The run record

**Files:**
- Create: `extensions/pstack/runs.ts`
- Test: `test/runs.test.ts`

**Interfaces:**
- Consumes: `Owner`, `withLock`, `writeJsonAtomic` (Task 1)
- Produces:
  - `type RecordState = "running" | "finished" | "cut-off" | "dismissed"`
  - `type RunKind = "role" | "duck" | "own"`
  - `interface RunRecord { id; kind: RunKind; label; agent; model?; thinking?; readonly: boolean; readonlyHelper: boolean; background: boolean; cwd; worktree?; branch?; epic?: string; story?: string; stage?: string; origin?: string; sessionFile: string; owner: Owner; state: RecordState; startedAt: number; endedAt?: number; lastActivity: number; lastTool?: string }` — `epic` is the epic slug; `origin` is the main conversation's Pi session id for `own` runs
  - `SESSIONS_DIR = ".pi/pstack/sessions"`, `SANDBOX_SESSIONS_DIR = "/work/.pstack/sessions"`
  - `hostSessionFile(mainRoot: string, id: string): string`
  - `loadRuns(mainRoot: string, knownAgents: Set<string>): { runs: RunRecord[]; dropped: string[] }` — missing file → empty; an entry is dropped (its id in `dropped`) when its `sessionFile` is not directly inside the host sessions folder or `SANDBOX_SESSIONS_DIR`, its `agent` is not in `knownAgents`, its `state` or `kind` is unknown, or a field has the wrong type
  - `updateRuns(mainRoot: string, knownAgents: Set<string>, change: (runs: RunRecord[]) => RunRecord[]): RunRecord[]` — load, change and write under `withLock`
  - `cutOff(runs: RunRecord[], alive: (o: Owner) => boolean): RunRecord[]` — `state === "cut-off"`, or `"running"` with a dead owner
  - `claimRun(mainRoot: string, knownAgents: Set<string>, id: string, me: Owner, alive: (o: Owner) => boolean): RunRecord | undefined` — under the lock, succeeds only for a cut-off run; sets `state: "running"` and `owner: me`
  - `prune(runs: RunRecord[], now: number, epicDone: (slug: string) => boolean): { keep: RunRecord[]; remove: RunRecord[] }` — removes `finished`/`dismissed` `own` and `duck` records whose `endedAt` is more than 7 days ago, and `role` records whose epic is done

- [ ] **Step 1: Write the failing tests** in `test/runs.test.ts`:
  - `loadRuns drops a record whose session file is outside the sessions folders` (`sessionFile: "/etc/passwd"` and `"<root>/.pi/pstack/sessions/../x.jsonl"` both dropped, ids reported)
  - `loadRuns drops an unknown agent and an unknown state`
  - `cutOff lists a running record with a dead owner and not one with a live owner`
  - `claimRun: two claims on one cut-off run, one wins` (second returns undefined)
  - `claimRun refuses a running run whose owner is alive`
  - `prune keeps an own record 6 days after it ended and removes it after 8; keeps a role record until its epic is done`
- [ ] **Step 2:** Run `npm test`; the new tests fail.
- [ ] **Step 3:** Implement `runs.ts`. Compare session paths after `path.resolve` (host) or `path.posix.normalize` (sandbox) so `..` cannot escape.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Runs: a host-written record per subagent run".

### Task 3: Saved sessions, lasting ids, the journal and continuing a run

**Files:**
- Modify: `extensions/pstack/runner.ts` (`SpawnOptions`, `SubagentManager.start`, `reserveId`, the `launchPi` argument builder), `extensions/pstack/sandbox.ts` (`Sandbox`, `PlainSandbox`), `extensions/pstack/container.ts` (`ContainerSandbox`), `extensions/pstack/runs.ts` (`RunRecord` gains `sandboxRunId?: string`, kept only when it matches `^<id>-[0-9a-f]{8}$` for the record's own id)
- Test: `test/runner-sessions.test.ts`, `test/sandbox.test.ts`, `test/container.test.ts`

**Interfaces:**
- Consumes: `hostSessionFile`, `SANDBOX_SESSIONS_DIR` (Task 2)
- Produces:
  - `Sandbox.sessionFile(mainRoot: string, runId: string): string` — `PlainSandbox` returns `hostSessionFile` after making the folder; `ContainerSandbox` returns `${SANDBOX_SESSIONS_DIR}/${runId}.jsonl` and makes the folder in the container before the first run (through its exec path)
  - `SpawnOptions` gains `sessionFile?: string` (unset only for helpers a subagent starts, which keep `--no-session`), `continueNote?: string` and `agentSource?: () => string | undefined` (re-reads the agent or role prompt from disk; used by Task 4)
  - `interface RunJournal { started(run: SubagentRun, options: SpawnOptions): void; activity(run: SubagentRun): void; ended(run: SubagentRun): void }`
  - `new SubagentManager(onUsage, journal?: RunJournal)`; `SubagentManager.seedIds(ids: string[]): void` — sets the counter past the largest `a<n>` in `ids`
  - `SpawnOptions` gains `sandboxRunId?: string`: a continued container run passes its recorded value, and the task tool uses it instead of making a new one or calling `startInPlace`
  - `SubagentManager.start` with `continueNote` set: the same id, `--session <sessionFile>`, no `task.md` file, and `continueNote` as the only prompt argument

- [ ] **Step 1: Write the failing tests:**
  - `the runner passes --session with the run's session file and never --no-session` (fake sandbox records the args: includes `"--session", "<file>"`, excludes `"--no-session"`)
  - `a continued run passes the note as its prompt and sends no task.md` (args end with the note; `files` has no `task.md`)
  - `seedIds(["a3", "a12", "x"]) makes the next id a13`
  - `loadRuns keeps sandboxRunId a3-0123abcd on record a3 and drops a3-xyz or a4-0123abcd` (the field is dropped, not the record)
  - `the journal sees started, then activity at most every 15 s, then ended` (fake clock; two tool events 5 s apart → one activity call)
  - `PlainSandbox.sessionFile is <root>/.pi/pstack/sessions/<id>.jsonl and the folder exists`
  - `ContainerSandbox.sessionFile is /work/.pstack/sessions/<id>.jsonl` (fake exec sees `mkdir -p /work/.pstack/sessions` once)
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. The journal's `activity` is throttled in the manager to one call per 15 s per run (my value; the spec leaves it open). Every existing `manager.start` caller (`orchestrator.ts` `spawnRole`, `index.ts` `task`, `duck.ts`) passes `sessionFile: sandbox.sessionFile(mainRoot, id)`. Helpers a subagent starts (`depth > 0`, or `PSTACK_IN_SANDBOX=1`) keep `--no-session` and no journal: pass no `sessionFile` there.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Runner: saved sessions, lasting ids and continuing a run".

### Task 4: Refresh at the next safe break

**Files:**
- Modify: `extensions/pstack/runner.ts` (`RunEvents`, `SubagentManager`, `SubagentRun`)
- Test: `test/runner-refresh.test.ts`

**Interfaces:**
- Consumes: Task 3's `continueNote`, `agentSource`, `sessionFile`
- Produces:
  - `SubagentRun.refreshPending?: boolean`
  - `RunEvents` gains an `onTurnEnd(withTools: boolean)` callback, called on `turn_end` with `toolResults.length > 0`
  - `SubagentManager.refreshAll(note: string): number` — marks every running run that has a `sessionFile` and returns how many

Behaviour:
- On a pending run's `turn_end` with tool results, the manager stops the process through `sandbox.stopRun` and, when it exits, starts it again with the same `SubagentRun`, the same id, `continueNote: note`, and `agentPrompt` from `agentSource?.() ?? the old prompt`. `run.done` does not resolve in between, the status stays `running`, and the dashboard sees `refreshPending` cleared once it restarts.
- A `turn_end` without tool results is the last reply: the run is not stopped.
- A run that ends first (`agent_settled`, exit) resolves as today.
- A user `stop` during a refresh wins: no restart.

- [ ] **Step 0: Confirm the safe break against Pi.** Read Pi's session writer in the installed package (`C:\Users\zach\.pi\agent\install\releases\1.10.0\node_modules\@earendil-works\pi-coding-agent\dist`, search for where `toolResult` messages are appended and where `turn_end` is emitted) and confirm a tool result is written to the session file before `turn_end`. Put the finding, with file and line, in the report. If it is written after, stop on the next assistant `message_start` instead of `turn_end`, and change the tests below to match. Do not run `pi`.
- [ ] **Step 1: Write the failing tests** with a fake child that emits JSON lines:
  - `refresh stops a run only after turn_end, never between tool_execution_start and tool_execution_end`
  - `refresh does not stop a run on a turn_end without tool results`
  - `a refreshed run keeps its id and SubagentRun, and done resolves once, after the continued process ends`
  - `a refreshed run reads its agent prompt again from agentSource`
  - `stopping a run whose refresh is pending ends it as stopped and starts nothing`
  - `refreshAll counts only running runs with a session file`
  - `a run still launching when refresh is called is stopped at its first turn_end with tool results`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. Keep the run's `SpawnOptions` in the `processes` map so the restart can rebuild its launch; mark the stop with a `refreshing` set beside `stopped` so `finish` restarts instead of ending. A refresh stop is not the run's end: the task tool's `bringBack` does not run for it, so a container run's work comes back once, when it really ends. Test: `a refresh stop of a container run does not call finishInPlace; its real end calls it once`.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Runner: refresh a run at its next safe break".

### Task 5: Cut-off roles in the epic

**Files:**
- Modify: `extensions/pstack/epic.ts` (`Track`, `checkSpawn`), `extensions/pstack/store.ts` (`recoverAfterRestart`), `extensions/pstack/next.ts` (the next-steps text)
- Test: `test/epic-cutoff.test.ts`, `test/store.test.ts`, `test/next.test.ts`

**Interfaces:**
- Produces:
  - `Track.cutOff?: string[]` — ids in `running` that a restart cut off
  - `recoverAfterRestart(state: EpicState, cutOffIds: Set<string>): EpicState` — keeps an id in `running` (and adds it to `cutOff`) only when it is in `cutOffIds`; drops the rest as today
  - `resolveCutOff(state: EpicState, runId: string, choice: "continue" | "dismiss"): EpicState` — continue removes it from `cutOff` only; dismiss removes it from `cutOff` and `running`
  - `dismissAllCutOff(state: EpicState): EpicState`
  - `checkSpawn` refuses a step whose track has a non-empty `cutOff` with the waiting text (Global Constraints), naming the role and story

- [ ] **Step 1: Write the failing tests:**
  - `recoverAfterRestart keeps a recorded cut-off id and drops the others`
  - `checkSpawn refuses with the waiting text while a cut-off run is undecided`
  - `resolveCutOff continue keeps the run running; dismiss frees the step for a fresh spawn`
  - `dismissAllCutOff leaves no cutOff and no cut-off ids in running`
  - `the next-steps text names the cut-off role, story and /resume-agents`
- [ ] **Step 2:** Run `npm test`; they fail. Existing `recoverAfterRestart` callers pass an empty set until Task 7.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Epic: a story waits on a cut-off role".

### Task 6: One window drives an epic

**Files:**
- Modify: `extensions/pstack/orchestrator.ts` (`sessionStart`, `adopt`, `settings`, `spawnRole`, `commit`, `resumeAfterRestart`, the `/approve`, `/auto`, `/story`, `/replan` handlers), `extensions/pstack/core.ts`, `extensions/pstack/dashboard.ts`
- Test: `test/epic-owner.test.ts`

**Interfaces:**
- Consumes: `Owner`, `claimEpic`, `ownerAlive`, `pidAlive`, `startHeartbeat`, `newInstanceId` (Task 1)
- Produces:
  - the core holds `owner: Owner` (one per Pi process) and starts its heartbeat when it is made; the heartbeat stops on `session_shutdown` with reason `quit`
  - `Orchestrator.ownsEpic(): boolean` — claims through `claimEpic` when the epic has no live owner; checked at `sessionStart`, `adopt` and each `settings()` load
  - in a window that does not own the epic: `spawnRole` and the epic commands return the read-only refusal text; `commit` never saves; `resumeAfterRestart` does nothing; the dashboard shows the epic with "(read-only: driven by another Pi window)"

- [ ] **Step 1: Write the failing tests** with two orchestrators on one temp repo and an injected `alive`:
  - `a second window on the same repo neither redoes due effects nor saves the epic`
  - `a second window's role spawn is refused with the read-only text`
  - `a second window claims the epic once the first owner is stale, and then resumes it`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Orchestrator: one Pi window drives an epic".

### Task 7: Resume after a restart

**Files:**
- Create: `extensions/pstack/resume.ts`
- Modify: `extensions/pstack/orchestrator.ts` (`sessionStart`, a new `continueRole`), `extensions/pstack/index.ts` (`session_start`, the journal wiring, a new `/resume-agents` command, continuing an own-session run), `extensions/pstack/duck.ts` (records its runs as `kind: "duck"`)
- Test: `test/resume.test.ts`, `test/wiring.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6
- Produces:
  - `offerable(runs: RunRecord[], view: { sessionId: string; epicSlug?: string; ownsEpic: boolean }, alive: (o: Owner) => boolean): RunRecord[]` — cut-off records that are `role` or `duck` with `epic === epicSlug` and `ownsEpic`, or `own` with `origin === sessionId`
  - `type Choice = "continue" | "dismiss" | "later"`
  - `choicesFor(run: RunRecord): Choice[]` — `["dismiss", "later"]` for ducks, else all three
  - `askResume(ui: ExtensionUIContext, runs: RunRecord[]): Promise<Map<string, Choice>>` — one `ui.select` per run, titled `<agent> · <story or label> · <age> ago · last: <lastTool>`; Esc counts as later
  - `restartNote(at: number, worktree: string): string` — the restart note (Global Constraints)
  - `Orchestrator.continueRole(record: RunRecord): string | undefined` — undefined on success, else why not
- Behaviour:
  - `knownAgents` for `loadRuns`/`updateRuns` is the role names from `loadRoles`, the own-session agent types, `"general"`, and the duck's agent name.
  - The index's `RunJournal` (Task 3) writes the record through `updateRuns`: `started` adds it (`kind`, `origin: ctx.sessionManager.getSessionId()` for own runs, `epic` for roles and ducks), `activity` sets `lastActivity` and `lastTool` (the run's `activity` text), `ended` sets `finished` or, for a stopped run, `dismissed`.
  - At `session_start` with reason `startup` or `resume` in the main session: `seedIds` from the record; `prune` and delete the removed session files (host files directly, container files through the sandbox); `recoverAfterRestart` with the cut-off role ids; then `offerable`. With a UI and auto mode off, `askResume`. With no UI, or in auto mode: epic roles and ducks are dismissed (`dismissAllCutOff` and records set `dismissed`), and own runs stay cut off.
  - **Continue:** `claimRun`; check the session file exists (`fs.existsSync`, or a sandbox `test -f`) and the worktree too; then start it with `continueNote: restartNote(...)`, the same id, model, readonly flags and environment rebuilt as at spawn (roles through `continueRole`, which also sets `roleRuns` and the `done` follow-up; own runs through the same background report path as `task`). A missing file or worktree gives `Cannot continue <id>: <reason>.` and offers dismiss instead.
  - **Dismiss** sets the record `dismissed` and, for a role or duck, `resolveCutOff(..., "dismiss")`. For an own container run with a `sandboxRunId`, it first calls `finishInPlace(mainRoot, sandboxRunId)` and shows its result lines; a refused apply still dismisses, and says the work stays in `/work/runs/<runId>` until it is pruned. **Later** changes nothing.
  - Continuing an own container run passes its `sandboxRunId` (Task 3), so it works in the same folder from the same applied point.
  - Prune also removes a pruned container run's `/work/runs/<runId>` through the sandbox (nothing else ever removes it). Tests: `dismissing a cut-off own container run brings its work back first`; `pruning a container run removes its /work/runs folder`.
  - `/resume-agents` runs the same offer at any time.

- [ ] **Step 0: Confirm how Pi continues a session whose last tool call has no result** (a role cut off inside its `task` helper call). Read the same `dist` code for how a loaded session's context is built when an assistant tool call has no matching `toolResult`. Report the finding. If Pi fails or drops the call silently, `restartNote` adds: `Your last tool call did not finish; run it again if you still need it.` Do not run `pi`.
- [ ] **Step 1: Write the failing tests:**
  - `offerable lists an own run only in the conversation that started it`
  - `offerable lists epic roles only in the window that owns the epic`
  - `a duck is offered dismiss and later only`
  - `continue reuses the id, the session file, the model and the step's environment and credential rule` (fake manager captures the options: `PSTACK_STAGE`, `PSTACK_RESULT`, and credentials only for an `issues` step)
  - `continue with a missing session file refuses with the reason and starts nothing`
  - `with no UI, a cut-off epic role is dismissed and the story can respawn; an own run stays cut off`
  - `after later, the story waits and /resume-agents offers the run again`
  - `Pi quitting mid-refresh leaves one cut-off record, offered once, and continuing it starts one process`
  - `session start seeds ids so a new run never reuses a recorded id`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. Rebuild a role's prompt and environment through the same code `spawnRole` uses; extract it into a helper both call instead of copying it.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Resume: offer and continue the subagents a restart cut off".

### Task 8: `/reload` and `/refresh` refresh running subagents

**Files:**
- Modify: `extensions/pstack/index.ts` (`session_start` reason `reload`, a new `/refresh` command, the `agentSource` passed by `task`), `extensions/pstack/orchestrator.ts` (`agentSource` passed by `spawnRole` and `continueRole`), `extensions/pstack/duck.ts`, `extensions/pstack/dashboard.ts` (shows `refresh pending`)
- Test: `test/wiring.test.ts`, `test/dashboard.test.ts`

**Interfaces:**
- Consumes: `refreshAll` (Task 4), the isolation work's image-tag function (find it: it hashes the Containerfile and the pins)
- Produces:
  - at `session_start` with reason `reload`, when the core already exists: `manager.refreshAll(refreshNote)`; when the count is above 0, notify the refresh notice, adding the image sentence when the sandbox is a container and the image tag computed now differs from the running container's
  - `/refresh`: `await ctx.reload()`
  - `agentSource` for a role re-reads the role file through `loadRoles` and rebuilds `rolePrompt`; for an own-session typed agent it re-reads that agent's file; for a general agent it is undefined

- [ ] **Step 1: Write the failing tests:**
  - `reload marks running subagents and notifies how many` (notice text exact)
  - `reload with no running subagents says nothing`
  - `/refresh calls ctx.reload`
  - `a refreshed role run gets the edited role file` (edit the temp role file between spawn and refresh; the restarted run's `agentPrompt` has the new text)
  - `the dashboard shows refresh pending on a marked run`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Reload and /refresh restart running subagents at a safe break".

### Task 9: Skills reach the container

**Files:**
- Modify: `extensions/pstack/container.ts` (the read-only mount list, built by the isolation work's session-start code), `docs/superpowers/specs/2026-12-13-agent-isolation-design.md` (the read-only mounts line)
- Test: `test/container.test.ts`, `test/probe.test.ts`

**Interfaces:**
- Produces: the container's read-only mounts include `~/.pi/agent/skills/` and the skill folders of packages listed in `~/.pi/agent/settings.json`, each at a fixed path under `/opt/pstack/user-skills/`, and only when the folder exists

- [ ] **Step 1: Write the failing tests:**
  - `the container mounts the user's skills folder read-only at a fixed path`
  - `a package's skills folder is mounted when settings.json lists the package`
  - `a missing skills folder is not mounted`
  - `the probe fails when a credential file sits in a mounted skills folder`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement, and add one line to the isolation design's "Read-only mounts" item: the user's skill folders, for refresh (this design).
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Container: mount the user's skills read-only".

### Task 10: README and the pi.md notes

**Files:**
- Modify: `README.md`, `docs/harness/pi.md`

- [ ] **Step 1:** In `README.md`, add a "Resume and refresh" section after the orchestrator section. Say what is saved, what a restart offers, what `/resume-agents`, `/reload` and `/refresh` do, the safe break, that one window drives an epic, and what applies only after a restart (Pi version, extensions). Keep the spec's wording for the notes and commands.
- [ ] **Step 2:** In `docs/harness/pi.md`, add one line pointing at Pi's `/resume` and `--continue` for the main session and at that section for subagents.
- [ ] **Step 3:** Run `npm test`; all pass.
- [ ] **Step 4:** Commit: "Docs: resume and refresh".

### Task 11: Tell herdr when pstack waits on the user

**Files:**
- Create: `extensions/pstack/herdr.ts`
- Modify: `extensions/pstack/next.ts` (a pure `waitingOnUser`), `extensions/pstack/orchestrator.ts` (updates the holder when the epic changes), `extensions/pstack/index.ts` (makes the holder in the main session, forwards the prompt events, re-emits on reload), `README.md` (one paragraph in "Resume and refresh")
- Test: `test/herdr.test.ts`, `test/next.test.ts`

**Interfaces:**
- Consumes: `Track.cutOff` (Task 5), the `/resume-agents` command name (Task 7)
- Produces:
  - `waitingOnUser(state: EpicState, auto: boolean): string | undefined` in `next.ts`: `epic <name>: waiting for /approve` when the epic is awaiting approval and auto is off; `epic <name>: story <id> is stuck, waiting for /story` for a stuck story; `epic <name>: waiting on your choice for the cut-off <role> on <story>: run /resume-agents` for an undecided cut-off role; the first that applies, in that order; else undefined
  - `HERDR_BLOCKED = "herdr:blocked"`
  - `class HerdrBlocked { constructor(emit: (event: string, data: unknown) => void); prompt(open: boolean): void; waiting(label: string | undefined): void; replay(): void }` — `prompt` forwards one open or close of a Pi question box; `waiting` holds at most one label and emits `{ active: false }` then `{ active: true, label }` only when it changes; `replay` re-emits every hold after a reload. Labels are one line of at most 200 characters.

The facts this rests on (herdr 0.9.5, Pi integration version 9, read 2026-12-14): the integration counts `herdr:blocked` events with `{ active: true, label }` up and `{ active: false }` down and reports blocked while the count is above zero, with the latest label; it ignores both outside Pi's TUI mode. It does not listen to `ui_prompt_start`.

- [ ] **Step 1: Write the failing tests:**
  - `waitingOnUser names /approve for an epic awaiting approval, and nothing in auto mode`
  - `waitingOnUser names /story for a stuck story and /resume-agents for an undecided cut-off role`
  - `a question box emits active true when it opens and active false when it closes`
  - `waiting emits only when the label changes, releasing the old hold first`
  - `replay re-emits the open prompt and the held label`
  - `a label with a newline or over 200 characters is cut to one line of 200`
  - `a subagent session makes no holder` (`PSTACK_SUBAGENT_ID` set, or `PSTACK_IN_SANDBOX=1`)
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. In `index.ts`, wire `pi.on("ui_prompt_start")` and `pi.on("ui_prompt_end")` to `prompt`, call `replay` on `session_start` with reason `reload`, and update `waiting` wherever the orchestrator saves the epic. A window that does not drive the epic (Task 6) holds no label.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "herdr: show when pstack waits on the user".

### Task 12: Follow-up messages to a finished subagent

**Files:**
- Modify: `extensions/pstack/index.ts` (the `task` tool's parameters and handler), `extensions/pstack/resume.ts` (shares the own-run continue path from Task 7), `README.md` (one paragraph in "Resume and refresh")
- Test: `test/followup.test.ts`

**Interfaces:**
- Consumes: `loadRuns`, `claimRun` (Task 2), `SpawnOptions.continueNote` and `sessionFile` (Task 3), Task 7's own-run continue path (session file and worktree checks, environment rebuilt as at spawn, background report)
- Produces:
  - `task` tool parameter `followUp?: string` (a run id); with it, `prompt` is the message and `role` and `agent` must be unset
  - `canFollowUp(record: RunRecord | undefined, sessionId: string): string | undefined` in `resume.ts` — undefined when allowed, else exactly one of: `no run <id>`, `<id> belongs to another conversation`, `<id> is an epic role; the epic drives it`, `<id> is a rubber duck`, `<id> is still running`, `<id> was cut off; use /resume-agents`, `<id> was dismissed`
  - Tool error text: `Cannot follow up <id>: <reason>.`

- [ ] **Step 1: Write the failing tests:**
  - `a follow-up continues the finished run with the same id and the message as its only prompt` (fake manager sees `continueNote` equal to the message and the recorded `sessionFile`)
  - `the answer comes back as a background report like a new task`
  - `canFollowUp refuses each case with its exact reason` (one assertion per reason above)
  - `a follow-up whose session file is gone refuses and starts nothing`
  - `two follow-ups to one run at once: the second is refused` (`claimRun` already held)
  - `followUp with role or agent set is refused`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. The record goes `finished` → `running` → `finished`; `lastActivity` updates as for any run. A container run's follow-up reuses its `sandboxRunId`, never calls `startInPlace`, and its end brings back only what changed since the last apply. Test: `a follow-up to a container run brings back only its new edits`.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Task: follow-up messages to a finished subagent".

### Task 13: Undoable curator edits

**Files:**
- Create: `extensions/pstack/curator-history.ts`
- Modify: `extensions/pstack/results.ts` (`CuratorResultSchema` edits gain `why: Type.Optional(Type.String())`), `extensions/pstack/effects.ts` (`writeRole` records before writing), `extensions/pstack/index.ts` (`/curator-history`, `/curator-undo`), the curator's role file and its brief text in `briefs.ts` (ask for a one-line `why`), `README.md`
- Test: `test/curator-history.test.ts`, `test/effects.test.ts`

**Interfaces:**
- Consumes: `writeJsonAtomic` (Task 1)
- Produces:
  - `HISTORY_KEEP = 100`; `historyDir(home: string): string` — `<home>/.pi/agent/pstack/curator-history`
  - `interface HistoryEntry { id: string; at: string; role: string; target: string; epic?: string; why?: string; before: string | null; after: string; undoes?: string }` — ids `h<n>`, one past the largest kept
  - `recordEdit(home: string, entry: Omit<HistoryEntry, "id" | "at">, now: Date): HistoryEntry` — writes `<id>.json`, then deletes the oldest past `HISTORY_KEEP`
  - `listHistory(home: string): HistoryEntry[]` — newest first; skips unreadable files
  - `undoEdit(home: string, id: string, confirm: (diff: string) => Promise<boolean> | undefined, now: Date): Promise<string>` — the result line

- [ ] **Step 1: Write the failing tests:**
  - `writeRole records an entry with the file before and after, the epic and the why`
  - `an edit to a role the user had no copy of records before: null, and undo removes the user copy`
  - `undo restores the file and records an entry with undoes set, which can itself be undone`
  - `undo when the file changed since the edit asks with the difference; no answer means nothing is written`
  - `undo with no UI and a changed file refuses: Cannot undo <id>: <file> changed since that edit and there is no UI to confirm.`
  - `undo of an unknown id: No curator edit <id>.`
  - `history keeps the newest 100 entries`
  - `curator output without why still parses`
- [ ] **Step 2:** Run `npm test`; they fail.
- [ ] **Step 3:** Implement. An entry is written before the role file; a failed history write stops the role write and says why. `/curator-history` shows `id`, time, role, epic and `why`, one line each.
- [ ] **Step 4:** Run `npm test`; all pass.
- [ ] **Step 5:** Commit: "Curator: undoable edits with a history".
