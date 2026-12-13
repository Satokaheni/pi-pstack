# Orchestrator Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the main Pi agent an orchestrator that runs the user's role-based workflow (spec, stories, waves, review loops, runtime proof, PRs) with models, gates and limits enforced by the pstack extension.

**Architecture:** Pure modules hold every rule (role and workflow parsing, the dependency graph, the epic state machine, review normalization, lessons, plan validation) and are unit-tested without Pi. Subagents return structured results through one `submit_result` tool whose schema depends on their stage. `index.ts` wires the pure modules to Pi: the `task` tool gains `role`/`story`, a new `epic` tool, `/approve`, `/auto`, `/orchestrator`, `/story`, orchestrator-mode tool blocking, and mechanical steps (test runs, push, PR) that run without a model.

**Tech Stack:** TypeScript on Pi 1.10 (`@earendil-works/pi-coding-agent`, `pi-tui`, `pi-ai`), `typebox` 1.3 (`Type`, `typebox/value`), Node 24 `node:test`, jiti 2.7 for loading TypeScript in tests, `git` and `gh` CLIs.

**Spec:** `docs/superpowers/specs/2026-12-12-orchestrator-design.md`

## Global Constraints

- Nothing merges a pull request, in any mode.
- A role's `model` is a full `provider/id`. If Pi cannot run it, the spawn fails with a message naming the role and the model. No fallback to the parent model.
- `PSTACK_SUBAGENT_MODEL`, when set, still replaces every model, roles included.
- Review loops default to 3 failing rounds (`interrogate`: 2). Each loop counts its own rounds.
- A `fail` verdict needs at least one proven blocker. Otherwise it is recorded as `pass` with notes.
- Rerun-checked stages: `tests-review`, `code-review`, `interrogate`. Rerun timeout 120 seconds.
- Per-story roles and the issue writer refuse to start before approval unless auto mode is on. Auto mode never skips loop limits and never merges.
- Lessons and epic state live in `<main checkout>/.pi/pstack/`, never in a story worktree. `.pi/pstack/` is added to `.git/info/exclude`.
- The Curator writes only to `~/.pi/agent/pstack/agents/`.
- Config lookup order, first found wins: `<repo>/.pi/pstack/`, then `~/.pi/agent/pstack/`, then the package root. Roles live in `agents/` under each, the workflow in `workflow.json`.
- Proof methods: `local` (the project's existing run path only), `sandbox` (a target named in `workflow.json` `sandboxes`), `none` (with a reason). A harness needs an accepted case in the plan. The Runtime Prover is read-only.
- Orchestrator mode is on by default in the main session. `/orchestrator off|on` toggles it. Subagents are never in orchestrator mode.
- Host packages (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`) go in `peerDependencies` with `"*"`, never in `dependencies`.
- Windows `pi.cmd` truncates a command-line prompt at the first double quote. Live-test prompts contain no double quotes.

## Review Focus

1. **Pi restarts mid-epic.** A stage whose subagent died with the old process must become spawnable again, not stay "running" forever. Test in Task 9.
2. **Role files saved with CRLF line endings or a UTF-8 BOM** (Windows editors) must parse the same as LF files. Test in Task 2.
3. **A subagent ends without calling `submit_result`** (crash, forgot, context limit). The stage stays where it was, the orchestrator is told "no result", and a respawn does not use up a round. Test in Task 6.
4. **No test command is known** when tests must run (the Test Writer never reported one and `testCommand` is `"detect"`). The story must not advance; the orchestrator gets a clear message. Test in Task 6.
5. **A second epic is started** while one is active in the same repository. It is refused with the active epic's name. Test in Task 5.

---

## File Structure

New files in `extensions/pstack/`:

| File | Responsibility |
| --- | --- |
| `frontmatter.ts` | Tiny `key: value` frontmatter parser shared by role files. |
| `roles.ts` | Parse role files, look them up across the three config dirs. |
| `workflow.ts` | `workflow.json` schema, defaults, validation with field-named errors. |
| `graph.ts` | Story dependency graph: validation and waves. |
| `results.ts` | TypeBox schemas for every `submit_result` payload, plan validation (proof method, sandbox, harness). |
| `epic.ts` | Pure epic state machine: phases, story stages, gates, rounds, back-edges, readiness, story commands. |
| `review.ts` | Normalize a review: proof rerun, unproven-fail rule. |
| `lessons.ts` | Append and read `lessons-learned.md`. |
| `store.ts` | Main checkout root, `.git/info/exclude`, epic state on disk, restart recovery. |
| `mechanics.ts` | `runCommand`, PR body, push and `gh pr create`. |
| `orchestrator-mode.ts` | Detect file-writing bash commands; the set of tools the orchestrator keeps. |

Modified: `index.ts` (wiring), `runner.ts` (role env, capture `submit_result`), `dashboard.ts` (epic line, story grouping), `models.ts` (strict resolution for roles), `package.json`, `README.md`, `docs/harness/pi.md`.

New content: 16 role files in `agents/`, `workflow.json` at the package root, `skills/orchestrate/SKILL.md`, `skills/deslop/`, `skills/thermo-nuclear-code-quality-review/`, `test/*.test.ts`, `scripts/test.mjs`.

---

### Task 1: Test setup and package manifest

**Files:**
- Create: `scripts/test.mjs`, `test/smoke.test.ts`
- Modify: `package.json`, `.gitignore`

**Interfaces:**
- Produces: `npm test` runs every `test/*.test.ts` with `node:test`, TypeScript loaded by jiti.

- [ ] **Step 1: Write `test/smoke.test.ts`**

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCost } from "../extensions/pstack/dashboard.ts";
test("loads extension TypeScript", () => assert.equal(formatCost(0.5), "$0.50"));
```

- [ ] **Step 2: Write `scripts/test.mjs`**

It finds Pi's bundled `node_modules` (env `PI_NODE_MODULES`, else the newest `~/.pi/agent/install/releases/*/node_modules`), creates a `node_modules` junction (Windows) or symlink at the repo root when none exists, then runs `node --import jiti/register --test test/` and exits with its code. It prints the directory it linked.

- [ ] **Step 3: Update `package.json`**

Add `"scripts": { "test": "node scripts/test.mjs" }` and `"peerDependencies"` with `"*"` for `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`. No `devDependencies`. `.gitignore` already has `node_modules/`.

- [ ] **Step 4: Run** `npm test` from `C:\Users\zach\Work\pi-pstack`. Expected: `# pass 1`, exit 0.

- [ ] **Step 5: Commit** `git add package.json scripts test && git commit -m "Add node:test setup and peer dependencies"`

---

### Task 2: Role files

**Files:**
- Create: `extensions/pstack/frontmatter.ts`, `extensions/pstack/roles.ts`, `test/roles.test.ts`

**Interfaces:**
- Produces:
  - `parseFrontmatter(text: string): { data: Record<string, string | string[] | boolean>; body: string }`. It strips a leading BOM and accepts CRLF. Values: `true`/`false` become booleans, `[a, b]` becomes `string[]`, `# comment` tails are dropped.
  - `type RoleKind = "author" | "reviewer" | "worker"`
  - `interface Role { name: string; description: string; model: string; thinking?: Effort; readonly: boolean; kind: RoleKind; skills: string[]; instructions: string; source: string }` (`Effort` from `models.ts`)
  - `class RoleError extends Error`
  - `parseRole(text: string, source: string): Role | undefined`: `undefined` when the frontmatter has no `kind` (a persona file such as `poteto-agent.md`); throws `RoleError` naming `source` and the field for a missing `name`/`model`, a `model` without `/`, an unknown `kind` or `thinking`.
  - `configDirs(repoRoot: string | undefined, home: string, pkgDir: string): string[]` returns `[<repoRoot>/.pi/pstack, <home>/.pi/agent/pstack, <pkgDir>]`, omitting the first when `repoRoot` is undefined.
  - `loadRoles(dirs: string[]): Map<string, Role>`: reads `<dir>/agents/*.md`; the first dir that defines a name wins.

- [ ] **Step 1: Write failing tests** in `test/roles.test.ts`:
  - `parses a role`: the spec's `code-writer` example gives `model "anthropic/claude-haiku-4-5"`, `thinking "off"`, `readonly false`, `kind "author"`, `skills []`, body trimmed.
  - `CRLF and BOM parse like LF` (Review Focus 2): the same text with `\r\n` and a leading `\uFEFF` deep-equals the LF result except `source`.
  - `persona file is not a role`: frontmatter with `name` and `description` only returns `undefined`.
  - `rejects model without provider`: `model: claude-haiku-4-5` throws `RoleError` whose message contains the source and `model`.
  - `first dir wins`: two temp dirs both defining `code-writer`; `loadRoles([a, b]).get("code-writer").source` is in `a`.

- [ ] **Step 2: Run** `npm test`. Expected: the new tests fail (module not found).
- [ ] **Step 3: Implement** `frontmatter.ts` and `roles.ts` with the signatures above.
- [ ] **Step 4: Run** `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "Parse and look up role files"`

---

### Task 3: Workflow config

**Files:**
- Create: `extensions/pstack/workflow.ts`, `workflow.json` (package root), `test/workflow.test.ts`

**Interfaces:**
- Produces:
  - `type StageKey = "spec" | "spec-review" | "split" | "issues" | "impl" | "impl-review" | "tests" | "tests-review" | "code" | "code-review" | "proof" | "deslop" | "thermo" | "interrogate" | "curator"`
  - `type Loop = "spec" | "impl" | "tests" | "code" | "proof" | "thermo" | "interrogate"`
  - `interface WorkflowConfig { roles: Record<Exclude<StageKey, "interrogate">, string> & { interrogate: string[] }; maxRounds: Record<Loop, number>; maxParallelStories: number; autoMode: boolean; testCommand: string; sandboxes: Record<string, string[]>; trackIssues: boolean; interrogateRisky: boolean; curator: boolean; lessonsPerBrief: number }`
  - `DEFAULT_WORKFLOW: WorkflowConfig`: roles map each stage to the spec's default role names (`spec` → `spec-planner`, `spec-review` → `spec-reviewer`, `split` → `story-splitter`, `issues` → `issue-writer`, `impl` → `impl-planner`, `impl-review` → `impl-reviewer`, `tests` → `test-writer`, `tests-review` → `test-reviewer`, `code` → `code-writer`, `code-review` → `code-reviewer`, `proof` → `runtime-prover`, `deslop` → `deslopper`, `thermo` → `thermonuclear-reviewer`, `interrogate` → `["interrogator-a", "interrogator-b"]`, `curator` → `curator`); `maxRounds` 3 each except `interrogate` 2; `maxParallelStories` 3; `autoMode` false; `testCommand "detect"`; `sandboxes {}`; the three switches true; `lessonsPerBrief` 10.
  - `parseWorkflow(json: string, source: string): WorkflowConfig`: deep-merges the parsed object onto `DEFAULT_WORKFLOW`, validates with `Value.Check`/`Value.Errors` from `typebox/value`, and throws `Error` whose message names `source` and the failing path (such as `/maxRounds/code`).
  - `loadWorkflow(dirs: string[]): WorkflowConfig`: the first `<dir>/workflow.json` found, else `DEFAULT_WORKFLOW`.
- `workflow.json` at the package root is `DEFAULT_WORKFLOW` written out.

- [ ] **Step 1: Write failing tests**:
  - `partial file keeps defaults`: `{"maxRounds":{"code":5}}` gives `maxRounds.code 5`, `maxRounds.thermo 3`.
  - `bad field names its path`: `{"maxRounds":{"code":"x"}}` throws with `/maxRounds/code` and the source.
  - `package workflow.json equals defaults`: parsing the repo's `workflow.json` deep-equals `DEFAULT_WORKFLOW`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** `workflow.ts` and write `workflow.json`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Workflow config with defaults and validation"`

---

### Task 4: Story graph and waves

**Files:**
- Create: `extensions/pstack/graph.ts`, `test/graph.test.ts`

**Interfaces:**
- Produces:
  - `interface StorySpec { id: string; title: string; acceptance: string[]; dependsOn: string[] }`
  - `class GraphError extends Error`
  - `computeWaves(stories: StorySpec[]): string[][]`: wave 1 holds stories with no dependencies, and each later wave holds stories whose dependencies all sit in earlier waves. Order inside a wave follows input order. Throws `GraphError` for a duplicate id, an unknown dependency (message names both ids), a self-dependency, or a cycle (message lists the ids in the cycle).

- [ ] **Step 1: Write failing tests**: `chain gives three waves` (a, b←a, c←b → `[["a"],["b"],["c"]]`); `diamond` (a; b←a; c←a; d←b,c → `[["a"],["b","c"],["d"]]`); `unknown dependency names ids`; `cycle lists members` (a←b, b←a, message contains `a` and `b`); `duplicate id`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** with Kahn's algorithm.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Story dependency graph and waves"`

---

### Task 5: Result schemas and plan validation

**Files:**
- Create: `extensions/pstack/results.ts`, `test/results.test.ts`

**Interfaces:**
- Consumes: `StageKey` (Task 3), `StorySpec` (Task 4), `WorkflowConfig`.
- Produces (TypeBox schema plus its `Static` type for each):
  - `Finding { title: string; severity: "blocker" | "note"; proven: boolean; command?: string; excerpt?: string; location?: string; change?: string }`
  - `ReviewResult { verdict: "pass" | "fail"; findings: Finding[] }`
  - `HarnessCase { what: string; simulates: string; evidence: string; whyNotNone: string; size: string; location: string }`
  - `PlanResult { summary: string; proofMethod: "local" | "sandbox" | "none"; proofDetail: string; sandboxTarget?: string; ports: number[]; harness?: HarnessCase }` (`proofDetail` is the command for `local`, the job or notebook for `sandbox`, the reason for `none`)
  - `TestsResult { command: string }`
  - `CodeResult { testWrong?: string }`
  - `ProofResult { ok: boolean; method: "local" | "sandbox"; steps: { command: string; output: string }[]; behavior: string; artifacts: string[] }`
  - `StoriesResult { stories: StorySpec[] }`
  - `IssuesResult { epic: number; stories: Record<string, number> }`
  - `CuratorResult { edits: { role: string; content: string }[] }`
  - `DoneResult { summary: string }` (spec author, deslop)
  - `type StageResult = { stage: StageKey; data: unknown }`
  - `schemaForStage(stage: StageKey): TSchema`: spec/deslop → Done, spec-review/impl-review/tests-review/code-review/thermo/interrogate → Review, split → Stories, issues → Issues, impl → Plan, tests → Tests, code → Code, proof → Proof, curator → Curator.
  - `validatePlan(plan: PlanResult, config: WorkflowConfig): string[]` returns problems: `none` with an empty `proofDetail`; `sandbox` with no `sandboxTarget` or a target not listed in any `config.sandboxes` array; a `harness` with any empty field; `local` with an empty `proofDetail`.

- [ ] **Step 1: Write failing tests**: `none needs a reason`; `sandbox target must be configured` (target `prod` with `sandboxes {"databricks":["dev-sandbox"]}` gives one problem naming `prod`); `harness case must be complete` (empty `evidence` reported); `valid local plan has no problems`; `schemaForStage maps reviews` (`Value.Check(schemaForStage("code-review"), {verdict:"pass",findings:[]})` is true).
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** `results.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Result schemas and plan validation"`

---

### Task 6: Review normalization and lessons

**Files:**
- Create: `extensions/pstack/review.ts`, `extensions/pstack/lessons.ts`, `test/review.test.ts`, `test/lessons.test.ts`

**Interfaces:**
- Produces:
  - `type Rerun = (command: string, cwd: string) => Promise<{ code: number | null; output: string; timedOut: boolean }>`
  - `RERUN_STAGES: ReadonlySet<StageKey>` = `tests-review`, `code-review`, `interrogate`.
  - `interface NormalizedReview { verdict: "pass" | "fail"; blockers: Finding[]; notes: Finding[]; downgraded: string[] }`
  - `normalizeReview(result: ReviewResult, stage: StageKey, cwd: string, rerun: Rerun): Promise<NormalizedReview>`. In a rerun stage, a proven blocker without `command` is downgraded. With a command, it is rerun, and it stays proven only when `code !== 0` or the output includes `excerpt`. A timed-out rerun downgrades. In other stages, a proven blocker needs non-empty `location` and `change`. `verdict` is `fail` only when at least one proven blocker remains.
  - `interface LessonEntry { date: string; epic: string; story?: string; author: string; reviewer: string; title: string; evidence: string }`
  - `formatLesson(e: LessonEntry): string`, a Markdown section `## <date> · <author> · <title>` followed by `Epic`, `Story`, `Reviewer`, `Evidence` lines.
  - `appendLessons(file: string, entries: LessonEntry[]): void` (creates parent dirs)
  - `recentLessons(file: string, author: string, n: number): string`: the last `n` sections whose author is `author`, joined, or `""`.

- [ ] **Step 1: Write failing tests**:
  - `unproven fail becomes pass`: one blocker `proven:false` → `verdict "pass"`, it lands in `notes`.
  - `rerun keeps a reproduced failure`: a fake rerun returns `code 1` → `fail`, 1 blocker.
  - `rerun drops a finding that passes`: fake returns `code 0`, output without the excerpt → `pass`, `downgraded` has the title.
  - `thermo needs location and change`: proven blocker with `location` only → `pass`.
  - `lessons round-trip by author`: append 3 entries (2 for `code-writer`), `recentLessons(file, "code-writer", 10)` contains both titles and not the third.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** both modules.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Review normalization with proof rerun, lessons file"`

---

### Task 7: Epic state machine, epic-level phases

**Files:**
- Create: `extensions/pstack/epic.ts`, `test/epic-phases.test.ts`

**Interfaces:**
- Consumes: Tasks 3–6 (`NormalizedReview` is the return type of `normalizeReview`).
- Produces:
  - `type EpicSize = "tiny" | "small" | "epic"`
  - `type EpicPhase = "spec" | "spec-review" | "split" | "awaiting-approval" | "issues" | "running" | "curate" | "done"`
  - `type StoryStage = "impl" | "impl-review" | "tests" | "tests-review" | "code" | "code-review" | "proof" | "deslop" | "thermo" | "interrogate" | "pr" | "done" | "stuck" | "dropped" | "blocked"`
  - `interface StoryState { spec: StorySpec; wave: number; stage: StoryStage; rounds: Partial<Record<Loop, number>>; extraRounds: Partial<Record<Loop, number>>; fixFor?: "proof" | "thermo" | "interrogate"; risky: boolean; plan?: PlanResult; testCommand?: string; branch?: string; worktree?: string; base?: string; issue?: number; prUrl?: string; draft?: boolean; running: string[]; interrogateResults: ReviewResult[]; stuckReason?: string }`
  - `interface EpicState { slug: string; name: string; size: EpicSize; phase: EpicPhase; approved: boolean; rounds: Partial<Record<Loop, number>>; stories: Record<string, StoryState>; order: string[]; epicIssue?: number; running: string[]; createdAt: number }`
  - `type Effect = { type: "run-tests"; story: string } | { type: "open-pr"; story: string; draft: boolean } | { type: "lessons"; entries: LessonEntry[] } | { type: "notify"; text: string } | { type: "curator-edits"; edits: CuratorResult["edits"] }` (`LessonEntry` from Task 6)
  - `startEpic(name: string, size: EpicSize, now: number): EpicState`: `epic` starts at `spec`. `small` and `tiny` start at `awaiting-approval` with one story `s1` (title = name, no dependencies), at stage `impl` for small and `code` for tiny. `tiny` is pre-approved.
  - `checkSpawn(state: EpicState, config: WorkflowConfig, stage: StageKey, story: string | undefined, auto: boolean): { ok: true } | { ok: false; reason: string }`
  - `recordSpawn(state, stage, story, runId): EpicState` and `recordExit(state, stage, story, runId, result: StageResult | undefined, now: number): { state: EpicState; effects: Effect[] }` for non-review stages
  - `recordReview(state, stage, story: string | undefined, runId, normalized: NormalizedReview, now): { state; effects }` for review stages; on a fail it emits `lessons` entries whose `author` is that loop's author role
  - `approve(state: EpicState): EpicState`: allowed only in `awaiting-approval`; moves to `issues` when `trackIssues` and size is `epic`, else to `running`.
- Rules for this task (epic level): `spec` → submit → `spec-review`. A review fail (after normalization, Task 6) returns to `spec`, increments `rounds.spec`, and emits `lessons`. At `maxRounds.spec + extraRounds` the epic notifies "spec loop stuck" and stays at `spec-review`. `split` → `StoriesResult` → `computeWaves`; a `GraphError` keeps phase `split` with a notify. Success fills `stories` with `wave` set and moves to `awaiting-approval`. With `auto` true, `checkSpawn` treats `awaiting-approval` as approved. `issues` → `IssuesResult` sets `epicIssue` and each story's `issue`, then `running`. `curate` → `curator-edits` effect, then `done`.
- A role whose stage does not match the phase is refused with a reason naming the expected stage.
- **Review Focus 3:** `recordExit` with `result` undefined leaves the phase unchanged, does not increment rounds, and emits `notify` containing `no result`.

- [ ] **Step 1: Write failing tests** (`test/epic-phases.test.ts`):
  - `epic walks spec to approval`: spec Done → spec-review pass → split with two stories → phase `awaiting-approval`, waves 1 and 2.
  - `story roles refused before approval`: `checkSpawn(state, cfg, "impl", "a", false)` is not ok and its reason contains `approval`.
  - `auto mode skips the wait`: same call with `auto` true is ok.
  - `spec review fail loops and stops at limit`: three failing reviews with one proven blocker each → `rounds.spec` 3, a notify containing `stuck`, and a 4th `spec` spawn refused.
  - `missing result does not consume a round` (Review Focus 3).
  - `tiny starts pre-approved at code`.
  - `cycle keeps phase split`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** the epic-level part of `epic.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Epic state machine: phases, approval, spec loop"`

---

### Task 8: Epic state machine, story pipeline

**Files:**
- Modify: `extensions/pstack/epic.ts`
- Create: `test/epic-stories.test.ts`

**Interfaces:**
- Consumes: Tasks 6 and 7 (`recordReview` and `recordExit` gain the story stages below).
- Produces:
  - `recordTests(state, story, passed: boolean, output: string): { state; effects }`
  - `readyStories(state, config, mergedPrs: ReadonlySet<string>, busy: ReadonlySet<number>): string[]`
  - `storyCommand(state, id, action: "pass" | "retry" | "drop", n?: number): { state; effects }`
  - `setRisky(state, id, risky: boolean): EpicState`
  - `recordPr(state, id, url: string, draft: boolean): EpicState`
- Pipeline (one story): `impl` (PlanResult; `validatePlan` problems keep it at `impl`, increment `rounds.impl`, and notify the problems) → `impl-review` → `tests` (TestsResult sets `testCommand`) → `tests-review` → `code` → effect `run-tests` → on pass, `code-review` (or back to `fixFor` when set) → `proof` (skipped when `plan.proofMethod` is `none`) → `deslop` → effect `run-tests` → `thermo` → `interrogate` (only when `risky` and `config.interrogateRisky`; it needs one result per role in `config.roles.interrogate` before deciding, and any normalized fail fails the stage) → `pr` (effect `open-pr`, draft false) → `done` after `recordPr`.
- A fail in `proof`, `thermo` or `interrogate` sets `fixFor` to that stage and moves to `code`. After the fix's test run passes, the story returns to `fixFor` and the field clears. A fail at `code-review` goes back to `code`. A failed test run after `code` goes back to `code` and increments `rounds.code`.
- **Back-edge:** a `CodeResult` with `testWrong` moves to `tests` once per story and increments `rounds.tests`. A second `testWrong` notifies and stays at `code`.
- **Limit:** at `maxRounds[loop] + extraRounds[loop]` the story becomes `stuck` with `stuckReason`, and effects are `open-pr` (draft true) plus a notify.
- **Review Focus 4:** `run-tests` with no `testCommand` and `config.testCommand === "detect"` gives `recordTests(state, id, false, "no test command")`. `index.ts` calls that and the notify says `no test command`. The story stays at `code` and no round is used.
- **Readiness:** a story is ready when the phase is `running`, it is not started, all its dependencies are `done` (for one dependency) or every dependency's PR is in `mergedPrs` (for several), fewer than `maxParallelStories` stories are active, and, for a story at `proof`, none of `plan.ports` is in `busy`. A story with several dependencies and unmerged PRs reports as waiting, and `index.ts` shows it as "waiting on merge".
- **Story commands:** `pass` moves past the current loop as if it passed; `retry n` adds `n` (default 1) to `extraRounds` for the stuck loop and returns to its author stage; `drop` sets `dropped` and marks dependents `blocked`.
- A story at `done`, plus all others `done`/`dropped`/`blocked`, moves the epic to `curate` when `config.curator`, else `done`.

- [ ] **Step 1: Write failing tests** (`test/epic-stories.test.ts`), with a fixture that runs a story to each point:
  - `happy path reaches pr` (proof method `local`, not risky): the stage sequence equals `["impl","impl-review","tests","tests-review","code","code-review","proof","deslop","thermo","pr"]`, with `run-tests` effects after `code` and `deslop`.
  - `none skips proof`.
  - `thermo fail returns via code then tests to thermo`: after the fail, the stage is `code` with `fixFor "thermo"`. After the code result, a `run-tests` effect; `recordTests(...true)` gives stage `thermo`.
  - `risky story waits for both interrogators`.
  - `test-wrong back-edge only once`.
  - `limit makes stuck with draft PR`: three failing code reviews give `stuck` with an `open-pr` effect where `draft` is true.
  - `no test command blocks without a round` (Review Focus 4).
  - `invalid plan stays at impl`: plan `none` with empty reason.
  - `one dependency waits for done, several wait for merge`.
  - `ports block parallel proof`.
  - `retry grants a round; drop blocks dependents`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** the story part of `epic.ts`. Keep the transition table as one data structure (stage → next stage, loop, author role key) rather than scattered conditionals.
- [ ] **Step 4: Run** `npm test`. Expected: pass, earlier epic tests included.
- [ ] **Step 5: Commit** `git commit -m "Epic state machine: story pipeline, loops, back-edges, readiness"`

---

### Task 9: Persistence and restart recovery

**Files:**
- Create: `extensions/pstack/store.ts`, `test/store.test.ts`

**Interfaces:**
- Produces:
  - `mainCheckoutRoot(cwd: string): string | undefined`: the parent of `git rev-parse --path-format=absolute --git-common-dir`, so it gives the main checkout from inside a worktree. `undefined` outside git.
  - `ensureExcluded(mainRoot: string): void`: adds `.pi/pstack/` to `<git-common-dir>/info/exclude` once.
  - `epicDir(mainRoot: string, slug: string): string` = `<mainRoot>/.pi/pstack/epics/<slug>`
  - `lessonsFile(mainRoot: string): string` = `<mainRoot>/.pi/pstack/lessons-learned.md`
  - `saveEpic(mainRoot: string, state: EpicState): void` (atomic write: temp file then rename)
  - `loadActiveEpic(mainRoot: string): EpicState | undefined`: the newest epic whose phase is not `done`.
  - `recoverAfterRestart(state: EpicState): EpicState`: clears every `running` list (story and epic). Stages are unchanged, so the same stage can be spawned again without using a round (Review Focus 1).
  - `slugify(name: string): string` (reuse `runner.ts`'s rule; export it from there).

- [ ] **Step 1: Write failing tests** with a temp git repo plus a worktree:
  - `main root from a worktree`.
  - `exclude added once` (call twice, one line).
  - `save and load active epic`.
  - `recover clears running but keeps stage` (Review Focus 1): a story at `code-review` with `running ["a3"]` → `running []`, stage `code-review`, rounds unchanged, and `checkSpawn` for `code-review` is ok.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** `store.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Epic persistence in the main checkout, restart recovery"`

---

### Task 10: Mechanics: commands, PR body, push and PR

**Files:**
- Create: `extensions/pstack/mechanics.ts`, `test/mechanics.test.ts`

**Interfaces:**
- Produces:
  - `runCommand(command: string, cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean }>`: runs through `bash -c` when `bash` is on PATH, else the platform shell. Merged stdout and stderr, last 64 KiB kept, killed at the timeout. This is the `Rerun` used by `review.ts`, with `timeoutMs` 120000.
  - `prBody(epic: EpicState, story: StoryState, reviewSummary: string, proofSummary: string): string`: sections `## Story`, the acceptance criteria as a list, `## Runtime proof` (method, key output, artifacts, or the `none` reason), `## Reviews`, and the last line `Closes #<issue>` when `story.issue` is set.
  - `openPr(opts: { cwd: string; branch: string; base: string; title: string; body: string; draft: boolean }): Promise<string>`: `git push -u origin <branch>`, then `gh pr create --base <base> --head <branch> --title <title> --body-file <tmp>` plus `--draft` when asked. Returns the URL from stdout, and throws with the command output on failure. Arguments go through `execFile` arrays, never a shell string.

- [ ] **Step 1: Write failing tests**:
  - `runCommand reports exit code and output` (`node -e "console.log('hi');process.exit(3)"` → `code 3`, output has `hi`).
  - `runCommand times out` (a 5 s sleep with a 200 ms limit → `timedOut true`).
  - `prBody has proof and closes` (issue 12, proof `none` with reason `Slack integration` → body contains `## Runtime proof`, `Slack integration`, and ends with `Closes #12`).
  - `openPr` is not unit-tested; Task 15 covers it live.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** `mechanics.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Mechanics: command runner, PR body, push and gh pr create"`

---

### Task 11: Orchestrator mode guard

**Files:**
- Create: `extensions/pstack/orchestrator-mode.ts`, `test/orchestrator-mode.test.ts`

**Interfaces:**
- Produces:
  - `ORCHESTRATOR_REMOVED_TOOLS = ["edit", "write"] as const`
  - `isWriteCommand(command: string): boolean`: true for output redirection to a file (`>`, `>>`; not `2>&1`, `>/dev/null`, `> NUL`), `tee`, `sed -i`, `rm`, `mv`, `cp`, `mkdir`, `touch`, `chmod`, `ln`, `git` with `add|commit|checkout|switch|reset|restore|apply|stash|merge|rebase|push|cherry-pick|am`, `npm|pnpm|yarn|bun` with `install|add|remove|i`, `pip install`, `npx` (may write), and `python`/`node` with `-c`/`-e` scripts that mention `write`. Checks each segment split on `&&`, `||`, `;`, `|`.

- [ ] **Step 1: Write failing tests**: a table of cases. True: `echo x > a.txt`, `sed -i s/a/b/ f`, `git commit -m x`, `ls && rm f`, `npm install`. False: `git status`, `git diff main`, `rg foo`, `cat a 2>&1`, `ls > /dev/null`, `gh pr view 1`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** `orchestrator-mode.ts`.
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Orchestrator mode: write-command detection"`

---

### Task 12: Wire it into Pi

**Files:**
- Modify: `extensions/pstack/index.ts`, `extensions/pstack/runner.ts`, `extensions/pstack/models.ts`
- Create: `test/wiring.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `models.ts`: `resolveRoleModel(role: Role, ctx): ModelChoice`. With `PSTACK_SUBAGENT_MODEL` set it returns that override (resolved as today). Otherwise it is an exact `provider/id` match in `ctx.modelRegistry.getAvailable()` with the role's `thinking`. When missing, it throws `Error("Role <name> needs model <model>, which Pi cannot run. Add the provider or change the role file <source>.")`.
  - `runner.ts`: `SpawnOptions` gains `env?: Record<string, string>`. `SubagentRun` gains `role?: string`, `story?: string`, `stage?: StageKey`, `result?: unknown`. The JSON stream parser stores the arguments of the last `submit_result` tool call in `run.result`, the same way it reads `report_step`.
  - `index.ts`:
    - **`task`** gains `role?: string`, `story?: string`. With `role`, it rejects `model`, `readonly` and `subagent_type`, finds the stage whose configured role is `role`, calls `checkSpawn` (refusal → the reason as the tool result), resolves the model strictly, and uses the role's `readonly` and instructions as `agentPrompt`. The instructions get the role's skill paths (`<pstack>/skills/<name>/SKILL.md`) and, for authors, `recentLessons(lessonsFile, role, config.lessonsPerBrief)`. It sets env `PSTACK_ROLE`, `PSTACK_STAGE`, `PSTACK_STORY`. Story stages run with `worktree` on the story's branch (created on the first story stage: base is the single dependency's branch, else the default branch). Without `role` while orchestrator mode is on, `readonly` is forced to true.
    - **On subagent exit**, results are routed: reviews through `normalizeReview` (with `runCommand`), then `recordReview`, otherwise `recordExit`. Then effects are applied: `run-tests` → `runCommand(testCommand, worktree, 600000)` → `recordTests`; `open-pr` → `openPr` → `recordPr`; `lessons` → `appendLessons`; `notify` → a message to the orchestrator; `curator-edits` → show a diff with `ctx.ui.editor`, then write on a yes (or right away in auto mode) to `~/.pi/agent/pstack/agents/<role>.md`, copying the package default there first. Every change is saved with `saveEpic`, and the orchestrator gets one follow-up message naming what is ready next (`readyStories`). `mergedPrs` comes from the existing `watchPrStates` poller: story PR URLs are registered with it, and a `merged` state adds the URL to the set and re-runs `readyStories`. `busy` holds the ports of stories currently at `proof`. A `proof` brief names the artifact folder `epicDir(mainRoot, slug)/proof/<story>/` and the allowed sandbox targets.
    - **In subagents with `PSTACK_STAGE`**, a `submit_result` tool is registered with `schemaForStage(stage)`. Its execute returns `Recorded.` The prompt section tells the role to end by calling it.
    - **`epic` tool** (main session only). Actions: `start {name, size}` (refused while `loadActiveEpic` returns one, naming it; Review Focus 5), `status`, `flag_risky {story, risky}`. `ensureExcluded` runs on start.
    - **Commands:** `/approve` (calls `approve`; says so when nothing awaits approval), `/auto on|off` (session flag; default `config.autoMode`), `/orchestrator on|off`, `/story <id> pass|retry [n]|drop`.
    - **Orchestrator mode** (main session, on by default): on `session_start` and on `/orchestrator on`, `pi.setActiveTools` drops `edit`/`write`; `/orchestrator off` restores them. `tool_call` on `bash` returns `{ block: true, reason }` when `isWriteCommand(command)` is true. The reason tells the agent to delegate through `task` with a role.
    - **`session_start`** loads the active epic and applies `recoverAfterRestart`.
    - **`before_agent_start`** (main session, orchestrator mode on) adds: "You are the orchestrator. Never edit code. Read `<pstack>/skills/orchestrate/SKILL.md` for any request that changes code." plus the active epic's one-line status.

- [ ] **Step 1: Write failing tests** in `test/wiring.test.ts` with a fake `pi` (a Proxy recording `registerTool`, `registerCommand`, `on`, `setActiveTools`) as the earlier dashboard harness did:
  - `registers epic, approve, auto, orchestrator, story`.
  - `orchestrator mode drops edit and write` (the session_start handler calls `setActiveTools` with a list lacking both).
  - `bash write blocked in orchestrator mode` (the `tool_call` handler returns `block: true` for `echo x > f`; `/orchestrator off`, then the same call returns undefined).
  - `role task refuses model param`.
  - `missing role model fails loudly` (registry without `openai/gpt-6-sol`, role `spec-reviewer` → the result names the role and the model).
  - `second epic refused` (Review Focus 5).
  - `submit_result only in staged subagents` (with `PSTACK_STAGE=code-review` set, `submit_result` is registered; without it, not).
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement** the wiring.
- [ ] **Step 4: Run** `npm test`. Expected: pass, all earlier tests included.
- [ ] **Step 5: Commit** `git commit -m "Wire orchestrator: role tasks, epic tool, gates, mechanics, orchestrator mode"`

---

### Task 13: Dashboard: epic line and story groups

**Files:**
- Modify: `extensions/pstack/dashboard.ts`, `extensions/pstack/index.ts`
- Modify: `test/smoke.test.ts` → rename to `test/dashboard.test.ts` and extend

**Interfaces:**
- Produces: `mountDashboard(setWidget, manager, todos, layout, epic?: () => EpicView | undefined)` where `interface EpicView { line: string; stories: { id: string; title: string; detail: string; stuck: boolean }[]; auto: boolean; orchestrator: boolean }`. `index.ts` builds it from the epic state. `line` looks like `checkout-flow · wave 2/3`, and `detail` like `wave 2 · code review 2/3` or `waiting on merge #12, #14`.
- The tab bar adds `line`, then `AUTO` and `ORCH` tags when set. The Agents tab draws one heading per story (`detail` in dim text, in the warning color when stuck) with that story's runs under it, plus runs without a story under "Other". Every line still fits the width.

- [ ] **Step 1: Write failing tests**: `tab bar shows epic, AUTO, ORCH` (stripped text contains all three at width 120, `visibleWidth` 120); `agents tab groups by story` (two stories, three runs → headings in story order, each run under its own heading, every line 100 columns).
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Dashboard: epic status, AUTO/ORCH tags, stories grouped"`

---

### Task 14: Roles, orchestrate skill, bundled skills, docs

**Files:**
- Create: `agents/<role>.md` for the 16 roles in the spec's table (spec-planner, spec-reviewer, story-splitter, impl-planner, impl-reviewer, test-writer, test-reviewer, code-writer, code-reviewer, runtime-prover, deslopper, thermonuclear-reviewer, interrogator-a, interrogator-b, issue-writer, curator), with frontmatter per the spec's table. `runtime-prover` and `curator` are `readonly: true`, as are all reviewers.
- Create: `skills/orchestrate/SKILL.md`, `skills/deslop/SKILL.md`, `skills/thermo-nuclear-code-quality-review/SKILL.md` (copied from `cursor/plugins` `cursor-team-kit` at the commit fetched, with an MIT notice line naming Cursor), and `test/roles-shipped.test.ts`
- Modify: `README.md`, `docs/harness/pi.md`

Each role body must say:

| Role | Must say |
| --- | --- |
| every role | End by calling `submit_result` with your result; your final message is a short summary. |
| reviewers | Fail only on proven blockers. Give `command` and `excerpt` (tests, code, interrogate stages) or `location` and `change` (spec, plan, thermo). Everything else is a note. |
| impl-planner | Choose one proof method; `local` means the existing run path only; default to `none` with a reason when nothing existing can run it; a harness needs the full harness case; declare ports. |
| impl-reviewer | Check the proof method and reject a harness without evidence that the existing path and sandboxes cannot exercise the change. |
| test-writer | Write failing tests first from the plan; report the exact test command. |
| code-writer | Make the tests pass, BDD style; never add a harness the plan does not list; report `testWrong` with a reason only when a test contradicts the acceptance criteria. |
| code-reviewer, thermonuclear-reviewer | Unplanned harness code is a proven blocker (file path plus the plan's missing entry). Thermonuclear reads `skills/thermo-nuclear-code-quality-review`. |
| runtime-prover | Read-only; run the plan's method as written; use only configured sandbox targets; never read or print secrets; tear down what you start; save artifacts to the proof folder named in the brief. |
| interrogator-a/b | The interrogate brief: break this change, prove each finding with a run. |
| story-splitter | Small, independently verifiable stories; prefer at most one dependency each; acceptance criteria per story. |
| issue-writer | Follow `.github/ISSUE_TEMPLATE/` when present; create the epic and story issues; attach sub-issues with `gh api repos/{owner}/{repo}/issues/{epic}/sub_issues -f sub_issue_id=<id>`; report numbers. |
| deslopper | Follow `skills/deslop`; behavior must not change. |
| curator | Read the lessons; propose minimal instruction edits per role as full new file content; never touch the package. |

`skills/orchestrate/SKILL.md` (model-invocable, no `disable-model-invocation`) covers: sizing (tiny, small, epic, with examples), driving stages with `task` `role`/`story`, what the plan report contains (spec summary, stories with waves and dependencies, proof method per story where known, cost-relevant notes), risk criteria for `flag_risky` (concurrency, security, auth, data migration, payments), reporting stuck stories with the commands to resolve them, and never editing code.

- [ ] **Step 1: Write failing test** `test/roles-shipped.test.ts`: `every default stage role ships`: `loadRoles([repoRoot])` has every role name in `DEFAULT_WORKFLOW.roles`; reviewers and `runtime-prover` are `readonly`; each body contains `submit_result`.
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Write** the 16 role files, the three skills, and the docs (README: orchestrator section, role and workflow files, `/approve`, `/auto`, `/orchestrator`, `/story`, credit for cursor-team-kit; pi.md: the new tools and commands).
- [ ] **Step 4: Run** `npm test`. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Default roles, orchestrate skill, bundled deslop and thermonuclear review, docs"`

---

### Task 16: Rubber duck before decisions (runs before Task 15)

**Files:**
- Create: `agents/rubber-duck-openai.md`, `agents/rubber-duck-anthropic.md`, `extensions/pstack/duck.ts`, `test/duck.test.ts`
- Modify: `extensions/pstack/workflow.ts`, `workflow.json`, `extensions/pstack/results.ts`, `extensions/pstack/index.ts` (ask_user), the orchestrator wiring from Task 12, `skills/orchestrate/SKILL.md`, `README.md`, `test/workflow.test.ts`, `test/roles-shipped.test.ts`

**Interfaces:**
- Consumes: Task 12's role spawning, run registry and `ask_user`; `WorkflowConfig`; `schemaForStage`.
- Produces:
  - `WorkflowConfig.rubberDuck: Record<string, string>` mapping orchestrator provider to duck role, default `{ "anthropic": "rubber-duck-openai", "openai": "rubber-duck-anthropic" }` (closed schema still rejects unknown top-level keys; the map itself is open).
  - Stage key `duck` (not a story stage, never gated by approval, no loop), `DuckResultSchema { verdict: "agree" | "disagree" | "unsure"; concerns: string[]; missedOptions: string[]; alternative?: string }`.
  - `duckRoleFor(config: WorkflowConfig, orchestratorProvider: string, roles: Map<string, Role>): { role: Role } | { error: string }`: error when no mapping, the role is missing, or the role's provider equals the orchestrator's provider (message names the role, its model and the fix).
  - `formatSecondOpinion(model: string, duck: DuckResult): string`, e.g. `Second opinion (gpt-6-sol): disagrees. It would pick: <alternative>. Concerns: ...`.
  - `ask_user` in the main session gains per-question `recommendation: string` (required) and a top-level `duck_run: string`. The call is refused unless `duck_run` names a finished duck run that started after the previous successful `ask_user` in this session and has a result. Each question shown to the user carries its recommendation and the second opinion.
  - The orchestrator spawns the duck with `task` `role: "rubber-duck"`; the extension resolves it to the mapped role for the session's current provider.

- [ ] **Step 1: Write failing tests**: `duckRoleFor picks the other family` (anthropic → rubber-duck-openai); `same family is refused` (a config mapping anthropic to an anthropic-model role gives an error naming the role and model); `ask_user refused without a duck run`; `ask_user refused with a duck run older than the previous ask`; `ask_user shows recommendation and second opinion` (fake UI captures the text, which contains the recommendation and `Second opinion (gpt-6-sol): disagrees`); `workflow default has rubberDuck map`; `duck roles ship` (both role files parse, readonly, other providers).
- [ ] **Step 2: Run** `npm test`. Expected: fail.
- [ ] **Step 3: Implement.** Role bodies: you are a rubber duck for a decision the orchestrator must bring to the user; restate the decision in one line; question each assumption; name missed options and risks; say whether you agree with the recommendation and why; never decide for the user; never edit files; end with `submit_result`. Update the orchestrate skill: every question to the user goes through `ask_user` with a recommendation after a duck run, including the plan approval (options Approve / Change / Re-plan); auto mode skips plan approval only. README: one short paragraph.
- [ ] **Step 4: Run** `npm test` and tsc. Expected: pass.
- [ ] **Step 5: Commit** `git commit -m "Rubber duck: cross-family second opinion before every user decision"`

---

### Task 15: Live run on Haiku

**Files:**
- Create (scratch, outside the repo): a launcher script setting `PSTACK_SUBAGENT_MODEL=anthropic/claude-haiku-4-5:off` and running `pi --model anthropic/claude-haiku-4-5 --thinking off` in the scratch GitHub repository the user names. Its prompt has no double quotes.

- [ ] **Step 1: Prepare the scratch repo**: a tiny Node HTTP server (`server.js` with `GET /health`), `package.json` with a `start` script and a `test` script, and a `compose.yaml` for podman. Commit and push.
- [ ] **Step 2: Run** an epic: two stories, story 2 depending on story 1 (story 1 adds `GET /version`, story 2 adds a version header using it). Start with `/orchestrator on` (default) and auto mode off.
- [ ] **Step 3: Check** and screenshot: the plan report arrives and nothing starts before `/approve`; the epic issue with two sub-issues; story 2's worktree branches from story 1's branch; the runtime proof section in each PR body; PR 2's base is PR 1's branch; the dashboard shows the epic line, waves, rounds, `ORCH`; `lessons-learned.md` gets an entry after a review fail (force one with a brief that tells the code reviewer to treat a missing `/version` content-type header as a blocker); the orchestrator's `edit` attempt is blocked. The plan approval comes through `ask_user` with a recommendation and a second opinion (with `PSTACK_SUBAGENT_MODEL` pinned to Haiku the duck runs on Haiku too; the cross-family check is covered by unit tests).
- [ ] **Step 4: Clean up**: close the PRs and issues, delete the branches, and stop any podman containers.
- [ ] **Step 5: Commit** any fixes found, then push the branch.

Expected cost: under $0.30 on Haiku.
