# Workflows From a File Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** pstack runs whatever workflow `workflow.json` lists (steps, kinds, agents, loops, checks), with the safety rules enforced in code, and today's fifteen steps shipped as the default file.

**Architecture:** A new `steps.ts` owns the workflow model: step types, the load-time safety rules, and the lookups the engine needs (counters, fail targets, phases, result kinds). The state machine in `epic.ts`/`epic-stories.ts` stops using its hard-coded `STAGES` table and reads a copy of the steps stored on the epic. Every consumer that names a stage (`results.ts`, `review.ts`, `briefs.ts`, `next.ts`, the dashboard, `orchestrator.ts`, `index.ts`, the orchestrate skill) switches to step kinds. Task 1 keeps the old config fields as a derived shim so every task stays green; Task 7 deletes it.

**Tech Stack:** TypeScript run by Pi's jiti, TypeBox for schemas, `node:test` with `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-13-workflow-file-design.md` (approved). It builds on `docs/superpowers/specs/2026-12-12-orchestrator-design.md`, which still binds.

## Global Constraints

- "With the default file, pstack behaves exactly as it does today." Default step ids keep today's stage names, and the existing tests are the regression oracle. Tests that build configs with `roles`, `maxRounds`, `trackIssues`, `interrogateRisky` or `curator` move to the new shape, keeping their assertions.
- "A file that breaks one is refused, and the error names the step and the rule." pstack "refuses to start an epic rather than run a half-valid workflow."
- No kind merges. The merge guard, the credential-free environment and the push rules are unchanged and don't read this file.
- Only the `issues` kind gets the user's GitHub credentials, with today's command allowlist.
- "A model deciding at run time which step comes next" is an anti-goal: step order comes only from the file, through code.
- The file is JSON, validated with TypeBox, looked up in the repo's `.pi/pstack/`, then `~/.pi/agent/pstack/`, then the package.
- No live Pi runs, no remote calls, no `git push` while building or testing. Unit tests only.
- Commits: `git -c user.email=7896387+Satokaheni@users.noreply.github.com commit`, message ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Type check: `C:/Users/zach/AppData/Local/Temp/claude/s/437510261735/scratchpad/tscheck/node_modules/.bin/tsc -p C:/Users/zach/AppData/Local/Temp/claude/s/437510261735/scratchpad/tscheck/tsconfig.json`. The only allowed error is the known `TodoItem` one in `index.ts`.
- Full tests: `npm test`. One file: `node --import jiti/register --test test/<file>.test.ts`.
- Don't touch `agents/comment-sicko.md`, `agents/poteto-agent.md`, `agents/runtime-prover.md` (line-ending noise only) or `docs/superpowers/specs/2026-12-13-agent-isolation-design.md` (another session's uncommitted draft). Stage files by path, never `git add -A`.

## Review Focus

1. One role used in two steps (one `reviewer` for plan review and code review): a spawn must run the step the story is at, not the first step that names the role. Test in Task 5.
2. `workflow.json` edited mid-epic, removing the step a story sits at: the epic keeps running from its own copy of the steps. Test in Task 2.
3. A repo file that sets only `autoMode` while `~/.pi/agent/pstack/workflow.json` has custom steps: the repo inherits the machine's steps. Test in Task 1.
4. A code writer's send-back to a review step that doesn't run for the epic's size (a tiny epic has no test review): a notice, and the tests run as they are; the story never moves to a step that doesn't apply. Test in Task 2.
5. A check command that hangs, floods output, or is refused by the remote guard: a timeout fails the check with the reason, the notice carries only the last 600 characters, and a refused command makes the story stuck without using a round. Test in Task 3.

---

### Task 1: The workflow model and loader

**Files:**
- Create: `extensions/pstack/steps.ts`
- Modify: `extensions/pstack/workflow.ts` (schema, defaults, `parseWorkflow`, `loadWorkflow`)
- Modify: `workflow.json` (the package default, rewritten to version 2)
- Create: `test/workflow-helpers.ts`
- Test: `test/workflow.test.ts`, new `test/steps.test.ts`

**Interfaces:**
- Produces, in `steps.ts`:
  - `type EpicSize = "tiny" | "small" | "epic"` (moved here; `epic.ts` re-exports it)
  - `type StepKind = "spec" | "review" | "split" | "approval" | "issues" | "curate" | "plan" | "write" | "check" | "proof" | "pr"`
  - `type ResultKind = "done" | "review" | "stories" | "issues" | "plan" | "tests" | "code" | "proof" | "curator" | "duck"`
  - `interface Step { id: string; kind: StepKind; agent?: string | string[]; onFail?: string; rounds?: number; afterFix?: "walk" | "return"; tested?: boolean; rerunTests?: boolean; sizes?: EpicSize[]; when?: "risky"; command?: string; purpose?: "tests" | "code" | "cleanup"; sendBackTo?: string }`
  - `interface Steps { project: Step[]; story: Step[] }`
  - `const DEFAULT_ROUNDS = 3`
  - `const RESERVED_IDS: ReadonlySet<string>`: `awaiting-approval`, `running`, `curate`, `done`, `stuck`, `dropped`, `blocked`, `duck`
  - `const DEFAULT_STEPS: Steps`: exactly the default below
  - `workflowProblems(steps: Steps): string[]`: shape and safety rules; each problem names the step id and the rule
  - `agentProblems(steps: Steps, roles: ReadonlySet<string>): string[]`: every agent names a known role
  - `findStep(steps: Steps, id: string): Step | undefined`
  - `agentsOf(step: Step): string[]`
  - `appliesTo(step: Step, size: EpicSize, risky: boolean): boolean`: `sizes` (default all) and `when`
  - `roundsOf(step: Step): number`: `step.rounds ?? DEFAULT_ROUNDS`
  - `failTarget(steps: Steps, id: string): string`: `onFail` for review/check/proof; `onFail ?? id` for write; `id` for plan and spec
  - `counterFor(steps: Steps, id: string): string`: `afterFix === "return"` gives `id`, else `failTarget`
  - `phaseOf(step: Step): string`: approval gives `"awaiting-approval"`, curate gives `"curate"`, every other project step its id
  - `resultKindOf(step: Step): ResultKind | undefined`: spec `done`, review `review`, split `stories`, issues `issues`, curate `curator`, plan `plan`, write by purpose (`tests` `tests`, `code` `code`, `cleanup` `done`), proof `proof`; approval, check and pr `undefined`
  - `legacyFields(steps: Steps)`: returns `{ roles, maxRounds, trackIssues, interrogateRisky, curator }` shaped as today. Temporary: Task 7 deletes it.
- Produces, in `workflow.ts`: `WorkflowConfig` gains `version: 2` and `steps: Steps`. It keeps `roles`, `maxRounds`, `trackIssues`, `interrogateRisky` and `curator` as fields filled by `legacyFields`, never read from a file. `parseWorkflow(json, source)` and `loadWorkflow(dirs)` keep their signatures.
- Produces, in `test/workflow-helpers.ts`: `withSteps(config, steps)`, `withoutStep(config, id)`, `patchStep(config, id, patch: Partial<Step>)`. Each returns a new `WorkflowConfig` with the legacy fields re-derived. Also `SMALL: Steps`, the spec's "small imported workflow" with agents `planner`, `coder` and `reviewer`, which later tasks' tests reuse.

The default, exactly (`rounds` omitted means 3):

| list | id | kind | agent | other fields |
|---|---|---|---|---|
| project | `spec` | spec | spec-planner | `sizes: ["epic"]`, `rounds: 3` |
| project | `spec-review` | review | spec-reviewer | `onFail: "spec"`, `sizes: ["epic"]` |
| project | `split` | split | story-splitter | `sizes: ["epic"]` |
| project | `approval` | approval | (none) | `sizes: ["small", "epic"]` |
| project | `issues` | issues | issue-writer | `sizes: ["epic"]` |
| project | `curator` | curate | curator | (none) |
| story | `impl` | plan | impl-planner | `sizes: ["small", "epic"]`, `rounds: 3` |
| story | `impl-review` | review | impl-reviewer | `onFail: "impl"`, `sizes: ["small", "epic"]` |
| story | `tests` | write | test-writer | `purpose: "tests"`, `rounds: 3`, `sizes: ["small", "epic"]` |
| story | `tests-review` | review | test-reviewer | `onFail: "tests"`, `rerunTests: true`, `sizes: ["small", "epic"]` |
| story | `code` | write | code-writer | `tested: true`, `rounds: 3`, `sendBackTo: "tests-review"` |
| story | `code-review` | review | code-reviewer | `onFail: "code"`, `rerunTests: true` |
| story | `proof` | proof | runtime-prover | `onFail: "code"`, `afterFix: "return"`, `rounds: 3`, `sizes: ["small", "epic"]` |
| story | `deslop` | write | deslopper | `purpose: "cleanup"`, `tested: true`, `onFail: "code"`, `sizes: ["small", "epic"]` |
| story | `thermo` | review | thermonuclear-reviewer | `onFail: "code"`, `afterFix: "return"`, `rounds: 3`, `sizes: ["small", "epic"]` |
| story | `interrogate` | review | [interrogator-a, interrogator-b] | `onFail: "code"`, `afterFix: "return"`, `rounds: 2`, `rerunTests: true`, `sizes: ["small", "epic"]`, `when: "risky"` |
| story | `pr` | pr | (none) | (none) |

`workflowProblems` refuses, each with a message naming the step id and the rule:
- duplicate ids; ids outside `^[a-z0-9][a-z0-9-]*$`; ids in `RESERVED_IDS`
- a project kind in `story` or a story kind in `project` (project: spec, review, split, approval, issues, curate; story: plan, review, write, check, proof, pr)
- `agent` missing on a kind that needs one, or present on approval, check or pr; an agent list on anything but review
- `onFail` missing on review, check or proof; present on any kind but those and write; not naming an earlier step in the same list of kind write, plan or spec
- `sendBackTo` on anything but a write step with purpose `code`; not naming an earlier review step
- `command` missing on check or present elsewhere; `tested` or `purpose` off write; `rerunTests` off review; `afterFix` off review, check or proof; `rounds` below 1; empty `sizes`
- the story list not ending in exactly one `pr` step
- rule 2: for each of `small` and `epic`, no `plan` step followed by a `proof` step, both applying to that size, before `pr`
- rule 3: a `purpose: "cleanup"` step before the first proof step
- rule 5: not exactly one approval step, or its `sizes` missing `small` or `epic`; a split step after the approval step; an issues step before the approval step. (A workflow with no split step is valid: it runs tiny and small epics, and Task 5's `epic start` refuses size `epic` for it. The spec's small example has no split.)
- more than one split, issues or curate step; a curate step that isn't last in `project`

`parseWorkflow` refuses a file with any of `roles`, `maxRounds`, `trackIssues`, `interrogateRisky` or `curator` at the top level with: `<source>: workflow.json uses the old format (roles, maxRounds and switches). Version 2 lists the steps instead: see the README's "Workflow file" section.` It refuses `version` other than 2 when present.

`loadWorkflow(dirs)` layers every `workflow.json` found, from the last dir (the package) to the first (the repo), over the built-in default. Settings merge field by field as today. `project` and `story` replace the list whole when a file has them. The merged result is checked with `workflowProblems`, and a problem throws `invalid workflow (<files used, most specific first>): <problems joined by "; ">`.

- [ ] **Step 1: Write the failing tests** in `test/steps.test.ts` and `test/workflow.test.ts`:
  - `default steps pass every rule`: `assert.deepEqual(workflowProblems(DEFAULT_STEPS), [])`.
  - `the legacy view of the default matches today`: `legacyFields(DEFAULT_STEPS)` deep-equals `{ roles: <today's roles map>, maxRounds: { spec: 3, impl: 3, tests: 3, code: 3, proof: 3, thermo: 3, interrogate: 2 }, trackIssues: true, interrogateRisky: true, curator: true }`.
  - `the design's small example loads`: the "small imported workflow" JSON from the spec, with `project` and `story`, has no problems.
  - One test per refusal above. Each asserts that some problem includes the step id and a word of the rule (for example `pr`, `proof`, `cleanup`, `approval`, `onFail`).
  - `counters follow the round rules`: on `DEFAULT_STEPS`, `counterFor` gives `spec-review`→`spec`, `impl-review`→`impl`, `tests-review`→`tests`, `code-review`→`code`, `code`→`code`, `deslop`→`code`, `proof`→`proof`, `thermo`→`thermo`, `interrogate`→`interrogate`.
  - `phases`: `phaseOf` gives `approval`→`awaiting-approval`, `curator`→`curate`, `split`→`split`.
  - `old format refused`: `parseWorkflow('{"maxRounds":{"code":5}}', "x.json")` throws a message containing `old format`.
  - `a repo file inherits the machine's steps` (Review Focus 3): temp dirs `repo` (`{"autoMode": true}`), `home` (the small example's steps), `pkg` (the default). `loadWorkflow([repo, home, pkg])` has `autoMode: true` and `steps.story.map((s) => s.id)` equal to the small example's ids.
  - `a repo file's story list replaces the machine's whole`.
- [ ] **Step 2: Run them to see them fail.** `node --import jiti/register --test test/steps.test.ts test/workflow.test.ts` fails on the missing module.
- [ ] **Step 3: Implement `steps.ts`, the new `workflow.ts` schema and loader, and the version 2 `workflow.json`.** The TypeBox schema keeps `additionalProperties: false` at the top level and on each step. Move existing tests that build `{ ...DEFAULT_WORKFLOW, <old key>: ... }` to the helpers, keeping their assertions.
- [ ] **Step 4: Run the full suite.** `npm test` passes with 0 failures, and the type check shows only the known error.
- [ ] **Step 5: Commit** `feat(workflow): version 2 workflow file with step lists and load-time safety rules`.

### Task 2: The engine runs the epic's steps

**Files:**
- Modify: `extensions/pstack/epic.ts`, `extensions/pstack/epic-stories.ts`, `extensions/pstack/store.ts` (`recoverAfterRestart` and loading only)
- Test: `test/epic-phases.test.ts`, `test/epic-stories.test.ts`, new `test/epic-steps.test.ts`

**Interfaces:**
- Consumes: everything Task 1 produces.
- Produces:
  - `EpicState` gains `steps: Steps`, the copy the epic started with. `EpicState.phase` and `StoryState.stage` become `string`. `Track.rounds` and `extraRounds` become `Record<string, number>`, keyed by counter step id. `StoryState.fixFor` becomes `string` (a step id). `stuckAt.loop` stays and holds a counter step id.
  - `startEpic(name: string, size: EpicSize, now: number, steps: Steps): EpicState`
  - `checkSpawn`, `recordSpawn`, `recordExit`, `recordReview`, `recordUncommitted` and `recordTests` keep their parameter order, with `stage: string` (a step id).
  - `limitOf(state: EpicState, track: Track, counter: string): number`: `roundsOf(findStep(state.steps, counter)) + extraRounds`.
  - `who(state: EpicState, id: string): string`, as today: `"code-writer (code)"`.
  - `commitsWork(state: EpicState, id: string): boolean`: the step is a write step. Replaces `COMMIT_LOOPS`.
  - `replan(state: EpicState, to: string): EpicState`: `to` must be a spec or split step before approval.
  - `Effect` gains `{ type: "run-check"; story: string; step: string }`, and `StoryState` gains `checkPending?: boolean`, set when a story enters a check step. Task 3 records the result and runs the command.
  - `storyCommand` takes any project step id that owns a counter in place of the literal `spec`.
  - Removed: `STAGES`, `isStageKey`, `loopRule`, `COMMIT_LOOPS`, `FixStage`, the `Loop` type.

Rules the engine applies, all from the spec:
- Project steps that apply to the epic's size run in list order, with phase `phaseOf(step)`. Every project step except curate runs before the stories. Curate runs once every story is done, dropped or blocked. Steps before the approval step are ungated. Steps after it wait for approval or auto mode.
- An epic or small epic with no approval step applying to it starts `approved: true`. Tiny starts approved, as today. Small starts at `awaiting-approval` with story `s1` at its first story step that applies.
- Pre-approval, for `small`: the first plan step, and the review steps right after it whose `onFail` is that plan step, may run while the epic awaits approval. Auto mode approves only once that review has passed (today's `planPending`).
- A story enters its next step that `appliesTo(size, risky)`. Reaching a check step sets `checkPending` and emits `run-check`. Reaching `pr` emits `open-pr`.
- A failure at step F moves the work to `failTarget(F)` and charges `counterFor(F)`. When `F.afterFix === "return"`, `fixFor = F`. Passing `failTarget(fixFor)` (after its test run when `tested`) enters `fixFor` directly.
- A tested write step's failed test run fails at that write step. Uncommitted work at write step W charges `counterFor(W)` and W runs again, as today.
- A code writer's `testWrong` charges a failure of `sendBackTo` once per story (`testWrongUsed`). When the `sendBackTo` step doesn't apply to the epic's size, emit `Story <id>: the Code Writer says a test is wrong (<text>), but <step> doesn't run for a <size> epic, so the tests run as they are.` and start the tests (Review Focus 4).
- A review step with more than one agent is a panel. It keeps one result per agent in `interrogateResults` (the stored name stays) and decides once all have reported: any fail fails it.
- A story id equal to a project step id is refused by the split, in place of today's reserved `spec`.

- [ ] **Step 1: Write the failing tests** in `test/epic-steps.test.ts`, pure and with no Pi, using `SMALL` from `test/workflow-helpers.ts`:
  - `a small epic walks plan to pr`: plan passes, approve, code (tests pass), lint check is reached and emits `run-check` (assert on the effect only; recording it comes in Task 3), and stop there.
  - `a review fail charges the target's counter`: `review` fails → story at `code`, `rounds.code === 1`.
  - `afterFix return skips straight back`: proof fails → `code`, `rounds.proof === 1`; code's tests pass → story at `proof`, not `lint`.
  - `a risky-only step is skipped for a story that isn't risky`: default steps; after thermo passes the story is at `pr`, and with `setRisky` it is at `interrogate`.
  - `a size-limited step is skipped`: tiny epic on the default starts at `code`; after code review passes it is at `pr`.
  - `the epic keeps its own steps` (Review Focus 2): start on `SMALL`, then pass a config whose steps lack `lint`; the story still reaches `lint` from `state.steps`.
  - `send-back to a step that doesn't run` (Review Focus 4): tiny epic, code result `{ testWrong: "x" }` → one notice containing `doesn't run for a tiny epic` and a `run-tests` effect; the story stays at `code`.
  - `split refuses a story id that is a project step id`: the default and a story `spec-review` → notice, epic stays at split.
- [ ] **Step 2: Run them to see them fail.** `node --import jiti/register --test test/epic-steps.test.ts`
- [ ] **Step 3: Rewrite the engine in `epic.ts` and `epic-stories.ts`** to read `state.steps` and the rules above. Keep every notice text that today's tests assert. `store.ts`: an epic file without `steps` loads with `DEFAULT_STEPS`.
- [ ] **Step 4: Move `epic-phases.test.ts` and `epic-stories.test.ts` to the new signatures** (`startEpic(..., DEFAULT_STEPS)`, helpers in place of old keys). Assertions don't change. Run `npm test`: 0 failures.
- [ ] **Step 5: Commit** `feat(epic): the state machine runs the epic's own steps`.

### Task 3: The check step kind

**Files:**
- Modify: `extensions/pstack/epic.ts` (effect, `recordCheck`), `extensions/pstack/effects.ts` (runs it), `extensions/pstack/orchestrator.ts` (restart re-run only)
- Test: `test/epic-steps.test.ts`, `test/wiring.test.ts` (or `wiring-core.test.ts`, wherever `run-tests` is tested today)

**Interfaces:**
- Consumes: Task 2's engine.
- Produces:
  - `recordCheck(state: EpicState, config: WorkflowConfig, id: string, passed: boolean, output: string, refused?: string): Step`. A pass enters the next step. A fail fails at the check step with headline `The <step> check failed (story <id>). Output: <last 600 chars, trimmed>`. `refused` makes the story stuck with `stuckAt: { loop: counterFor(check), stage: <check id>, tests: true }`, reason `<refused>: fix the <step> command in workflow.json, then /story <id> retry`, and no round used. `retry` on that stuck story re-emits `run-check`. A result with no check pending is ignored with a notice, like `recordTests`.
  - `Effects` runs `run-check` through the same path as `run-tests`: the story's worktree, `TEST_TIMEOUT`, the test environment, and `isForbiddenRemote` refusal. A timeout counts as a fail with output `timed out after 600 s`.
  - On restart, `checkPending` re-emits `run-check`, as `testsPending` re-emits `run-tests`.

- [ ] **Step 1: Write the failing tests** (Review Focus 5):
  - `a failing check sends the work back and counts a round`: `SMALL`, `recordCheck(..., false, "lint error")` → story at `code`, `rounds.code === 1`. After the next pass the story reaches `lint` again and `checkPending` is true.
  - `a passing check moves on`: → story at `review`.
  - `check output is cut to its last 600 characters`: 5,000 characters of output → the notice contains the last 600 and not the first.
  - `a refused check command makes the story stuck without a round`: `refused: "git push is refused"` → stage `stuck`, `rounds.code` unchanged, reason containing `workflow.json`.
  - In the wiring test: `run-check runs the step's command in the story worktree with the test timeout`, using the fake `runCommand`, and `a check that times out fails`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test`: 0 failures.**
- [ ] **Step 5: Commit** `feat(epic): check steps run a command and pass on exit 0`.

### Task 4: Results, reviews, briefs, next steps and the dashboard read kinds

**Files:**
- Modify: `extensions/pstack/results.ts`, `extensions/pstack/review.ts`, `extensions/pstack/briefs.ts`, `extensions/pstack/next.ts`, `extensions/pstack/index.ts` (`epicView` and `STAGE_LOOPS` only)
- Test: `test/results.test.ts`, `test/review.test.ts`, `test/dashboard.test.ts`, plus whichever tests cover `extensionFacts` and `nextSteps`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces:
  - `schemaForResult(kind: ResultKind): TSchema` replaces `schemaForStage`, with the same schemas: done `DoneResultSchema`, review `ReviewResultSchema`, stories, issues, plan, tests, code, proof, curator, duck.
  - `normalizeReview(result: ReviewResult, rerunTests: boolean, cwd: string, rerun: Rerun)`. `RERUN_STAGES` is removed.
  - `FactsInput.stage` becomes `step: string`. The facts come by kind:
    - spec: "Write the spec to".
    - plan: "Write the plan to".
    - The test-command line goes to write steps, and to review steps whose `failTarget` is a write step.
    - The proof folder goes to proof steps.
    - The sandbox line goes to plan steps, to review steps whose target is a plan step, and to proof steps.
    - The curator lines go to curate steps.
  - `nextSteps(board)` and `spawnProblem` read the epic's steps. `stageOfRole` is replaced by `stepsOfRole(steps: Steps, role: string): string[]`. `interrogatorsLeft` becomes `panelLeft(board, story): string[]`, for any panel step. `planPending` uses Task 2's pre-approval rule.
  - Dashboard counter for a step S: review, check and proof steps show `counterFor(S)`. Write and plan steps show their own counter when some step's `counterFor` is S. Anything else shows none. On the default this is today's `STAGE_LOOPS`.

- [ ] **Step 1: Write the failing tests:**
  - `a security review step gets test facts`: a custom review step `security` with `onFail: "code"`. `extensionFacts` contains `Test command:`.
  - `a lint check owns no counter display`: `epicView` for a story at `lint` in `SMALL` shows `code` counter rounds, like a review of code.
  - `the default dashboard matches today`: keep the existing dashboard assertions.
  - `panelLeft lists the panel agents not yet reported`, for a custom two-agent review step.
  - `normalizeReview without rerun proves by location`: the existing review tests, rewritten to pass `rerunTests` explicitly.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test`: 0 failures.**
- [ ] **Step 5: Commit** `refactor: results, reviews, briefs and the dashboard read step kinds`.

### Task 5: The orchestrator and subagents run steps

**Files:**
- Modify: `extensions/pstack/orchestrator.ts`, `extensions/pstack/index.ts` (child env, `submit_result`, the issue-writer allowlist, tool text, `/replan`)
- Test: `test/wiring.test.ts`, `test/wiring-core.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  - Spawning with `role` resolves the step through `stepsOfRole(state.steps, role)`. It takes the step the story (or the epic, for project steps) is at when the role is one of its agents. Otherwise it takes the first, so `checkSpawn` gives today's out-of-order message. A role in no step is refused: `Role <role> has no step in the workflow. Step agents: <list>.`
  - Child env: `PSTACK_STAGE=<step id>` and new `PSTACK_RESULT=<resultKindOf(step)>`. `credentials: true` only when `step.kind === "issues"`.
  - `index.ts`: `isStage` becomes "`PSTACK_RESULT` is a `ResultKind`". `submit_result` uses `schemaForResult(PSTACK_RESULT)`. The issue writer's allowlist and tool allowlist apply when `PSTACK_RESULT === "issues"`. The duck keeps `DUCK_STAGE` and result kind `duck`.
  - The proof folder is made for proof steps and the plans folder for plan steps. A role result goes to `recordReview` when its result kind is `review`, with `step.rerunTests`. The commit check applies to write steps. The `epic risky` message names the steps with `when: "risky"`.
  - Starting an epic runs `agentProblems(config.steps, roleNames)`. On problems, or on a `loadWorkflow` error, `epic start` refuses with the problems listed, and no epic is created. Size `epic` is refused when no split step applies to `epic`: `This workflow has no split step, so it runs tiny and small changes only.`
  - Safety rule 8 holds by construction: a curator result names roles only. A test pins it.
  - `/replan <step id>` accepts the ids of spec and split steps before approval. Its description lists them from the loaded workflow.
  - Tool descriptions stop listing stage names. They say "a step of the active epic" and point to the workflow the orchestrator is given (Task 6).

- [ ] **Step 1: Write the failing tests:**
  - `one role in two steps runs the story's current step` (Review Focus 1): a workflow where `reviewer` is the agent of both `plan-review` and `review`. With the story at `review`, spawning `reviewer` records a run at `review`.
  - `issues kind gets credentials and no other step does`: a custom issues step id `tickets` spawns with `credentials: true`; `code` spawns without.
  - `a workflow naming a missing role refuses to start an epic`: the message contains the role name, and no epic file is written.
  - `submit_result uses the step's result kind`: a child with `PSTACK_RESULT=tests` gets the tests schema.
  - `epic start refuses size epic without a split step`: `SMALL`, size `epic` → the message above.
  - `a curator edit cannot reach the workflow file`: a curator result with `role: "workflow.json"` (and with `role: "../workflow"`) writes nothing, and the notice names it as an unknown role.
  - The existing wiring tests pass unchanged in their assertions.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test`: 0 failures. Type check: only the known error.**
- [ ] **Step 5: Commit** `feat(orchestrator): spawn, record and brief by workflow step`.

### Task 6: The orchestrator is briefed on the loaded workflow

**Files:**
- Modify: `extensions/pstack/briefs.ts` (new `workflowBrief`), `extensions/pstack/index.ts` (`before_agent_start`, orchestrator mode only), `skills/orchestrate/SKILL.md`
- Test: the test file that covers `extensionFacts`, and `test/wiring.test.ts` for the injection

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces:
  - `workflowBrief(steps: Steps): string`, a `## This repository's workflow` section that lists:
    - the project steps, then the story steps, one line each: `<id> — <kind> — <agents or "the extension"> [— on fail: <onFail>] [— sizes: …] [— risky stories only] [— runs: <command>]`;
    - the safety rules, in one short paragraph.
  - When orchestrator mode is on, `before_agent_start` appends `workflowBrief(loadWorkflow(...).steps)`. A load error appends the error instead, plus the line `Fix workflow.json before starting an epic.`
  - `SKILL.md` section 2 becomes "The steps":
    - a table of kinds and what a brief for each must give, worded from today's table: a review brief gives what its `onFail` target produced (spec path, plan path, or branch and test command);
    - the instruction to follow the workflow section the extension adds;
    - nothing that lists the fifteen default steps as the only order.

    Sections 1, 4, 5 and the `/replan` text say "the workflow's steps", "steps marked risky-only" and `/story <id>` in place of the fixed stage names.

- [ ] **Step 1: Write the failing tests:**
  - `workflowBrief lists the steps in order`: for `SMALL`, the line for `lint` contains `check`, `the extension` and `npm run lint`.
  - `orchestrator mode adds the workflow to the system prompt`: the `pstack` section contains `This repository's workflow`.
  - `a broken workflow is reported in the prompt`: it contains `Fix workflow.json`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement, and rewrite the skill sections.**
- [ ] **Step 4: `npm test`: 0 failures.**
- [ ] **Step 5: Commit** `feat(orchestrate): brief the orchestrator on the loaded workflow`.

### Task 7: Remove the old fields and document the file

**Files:**
- Modify: `extensions/pstack/workflow.ts`, `extensions/pstack/steps.ts` (delete `legacyFields`), `test/workflow-helpers.ts`, every remaining reader of `config.roles`, `maxRounds`, `trackIssues`, `interrogateRisky` or `curator`
- Modify: `README.md` ("Workflow file" section)

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces: `WorkflowConfig` without the five legacy fields.
  - README "Workflow file" covers:
    - the version 2 format, with the step field table and the kinds table from the spec;
    - the small example;
    - the safety rules, and that a breaking file is refused;
    - how files layer;
    - that an epic keeps the steps it started with.

- [ ] **Step 1: Delete the fields and `legacyFields`.** The type check then lists every remaining reader. Move each to the steps.
- [ ] **Step 2: Check that no stage name is left in code.** `grep -nE '"(impl|impl-review|tests-review|code-review|deslop|thermo|interrogate|spec-review|curator)"' extensions/pstack/*.ts` matches only `DEFAULT_STEPS` in `steps.ts` and role-name strings (`"curator"` as an agent).
- [ ] **Step 3: Write the README section.**
- [ ] **Step 4: Run the full suite and the type check.** `npm test` passes with 0 failures, and the type check shows only the known error.
- [ ] **Step 5: Commit** `refactor(workflow): drop the old config fields; document version 2`.
