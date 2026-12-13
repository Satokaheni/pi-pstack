# Workflows from a file (part 1 of adaptive pstack)

Status: approved by the user, 2026-12-13. Builds on the orchestrator design (`2026-12-12-orchestrator-design.md`) and the `orchestrator` branch.

## Intent

pstack runs one fixed workflow today: fifteen steps in a fixed order, written into `epic.ts` as a transition table. `workflow.json` can swap which role runs a step and change round limits, but it cannot add, drop or reorder steps.

The user wants to set Pi up on a new machine by pointing it at the old harness's files (`copilot.md`, `AGENTS.md`, an agents folder, whatever that harness used). Pi should learn the workflow from them and run it. That is three parts, built in this order:

1. **This design:** the workflow is a file pstack runs. Steps, their agents, their order, their loops and their checks all come from the file.
2. The importer: reads the old harness's files, writes a workflow file and role files, and recommends steps the old workflow seems to lack. Recommendations the user turns down are left out, and the workflow runs as the user had it.
3. The plugin and skill finder: finds what the old agents rely on that Pi lacks, by searching GitHub and the web or by drafting its own, and proposes each one to the user before anything is installed or created.

Part 1 comes first because parts 2 and 3 need something to write to.

## Goals

- A workflow is data: an ordered list of steps per level, each naming its kind, its agent and its loop. pstack's code enforces the file exactly. No model reinterprets the workflow at run time.
- Any workflow made of the known step kinds runs, including ones far smaller or larger than pstack's default. Example: "write the code, have the reviewer check it, open a PR", plus the safety steps.
- A new **check** step kind runs a command, such as lint or a build, and passes or fails on its exit code. (User decision.)
- The safety rules hold whatever the file says, and a file that breaks one is refused at load with the reason.
- Today's fifteen steps ship as the default file. With the default file, pstack behaves exactly as it does today.

## Non-goals

- The importer and the plugin finder (parts 2 and 3).
- A human sign-off step partway through a story. The user asked only for the check step. The approval step before stories start stays.
- Step kinds beyond the list below. A new kind is a code change.
- Conditions beyond epic size and the story's risky flag.
- OS isolation. That is its own design (`2026-12-13-agent-isolation-design.md`). Where it needs a setting, the setting lives in this file (see "Safety rules").

## Anti-goals

- A workflow file that can switch off a safety rule.
- The default file behaving differently from today's code in any way a test can see.
- A model deciding at run time which step comes next.

## Constraints

- Everything from the orchestrator design still binds. That covers each role's model, review verdicts, round limits, the approval gate, lessons learned, wave order, runtime proof, no harness without proof, the rubber duck, and never merging.
- The file is JSON, validated with TypeBox, and found by the same lookup as roles. The repo's `.pi/pstack/` wins, then `~/.pi/agent/pstack/`, then the package. A machine-wide file in `~/.pi/agent/pstack/workflow.json` is what the importer in part 2 writes. A repo can override it.
- No live Pi runs and no remote calls while building or testing. Unit tests only.

## Approaches considered

- **A. The workflow becomes a file pstack runs (picked by the user).** Step kinds and safety rules live in code, and the file says which steps run in which order with which agents. The code enforces it, so steps can't be skipped. It means rebuilding the transition table into a general one.
- **B. Fit imported agents into pstack's fifteen steps and switch off the rest.** This is a smaller change, but a step pstack doesn't already have (a security review, a docs pass) has nowhere to go, so it doesn't adapt.
- **C. Pi reads the old workflow and follows it.** Only the safety rules are in code. It needs the least code, but nothing makes the steps run in order, so reviews can be skipped.

## The workflow file

`workflow.json` gains a `version: 2` and two step lists, `project` and `story`. The settings that are not steps stay at the top level: `maxParallelStories`, `autoMode`, `testCommand`, `sandboxes`, `lessonsPerBrief`, `orchestratorAllowTools`, `rubberDuck`.

Each step has:

| Field | Meaning |
|---|---|
| `id` | Unique name. Shown on the dashboard and stored in epic state. |
| `kind` | One of the kinds below. Decides what the step's result must look like and what code runs around it. |
| `agent` | The role that does the step. A review step can name several roles, and then every one must pass (today's interrogators). A check step has no agent. |
| `onFail` | For review, check and proof steps: the earlier step a failure sends the work back to. For write steps (optional, default the step itself): where a failed test run or uncommitted work after this step goes. Deslop uses it to send failures to `code`, as today. |
| `rounds` | A loop limit. Past it, the story is stuck, as today. See "Round counters" below for which counter each failure charges. |
| `afterFix` | `"walk"` (default): after a fix, the story walks forward through every step again. `"return"`: after the fix's test run passes, it goes straight back to the step that failed. Today's proof, thermo and interrogate behave as `"return"`. |
| `tested` | For write steps: tests run after the step, and a failure goes to the step's `onFail`. |
| `purpose` | Write steps only: `"tests"`, `"code"` (default) or `"cleanup"`. It decides the result shape. A tests writer reports the test command (which becomes the story's command when `testCommand` is `"detect"`). A code writer may send the work back once (see `sendBackTo`). A cleanup writer reports a summary and must come after the proof (see "Safety rules"). Exactly today's three result shapes. |
| `rerunTests` | For review steps: the extension reruns the tests before taking the verdict, as today for test review, code review and interrogate. |
| `sizes` | The epic sizes the step runs for (`tiny`, `small`, `epic`). Default: all. Replaces today's size rules. |
| `when` | `"risky"`: runs only for stories marked risky. Replaces `interrogateRisky`. |
| `command` | Check steps only: the command to run. |
| `sendBackTo` | Code writers only: an earlier review step whose author this writer may send the work back to once, claiming its input is wrong. It counts as a failure of that review. Today's Code Writer has this with `tests-review` ("a test is wrong"), which sends the work to `tests`. |

### Round counters

Each failure charges exactly one counter, and the counter's limit is a step's `rounds`:

- A failure at a step with `afterFix: "return"` charges that step's own counter (its own `rounds`). Today: proof 3, thermo 3, interrogate 2, each counted apart.
- Every other failure charges the counter of the step the work is sent to (the target's `rounds`). Today: spec-review fails charge `spec`, impl-review fails charge `impl`, tests-review fails charge `tests`, and code review, failed test runs and Deslop failures all charge `code`.

Counters are stored by step id. This reproduces today's seven loops exactly with the default file, so the dashboard's "code review 2/3", `/story retry` and `pass` keep working. (My call, from the builder check.)

### Where the stories run

Project steps run before the stories, in order, except `curate` steps, which run after every story has settled. No other project step can follow the stories. A final epic-level review after the stories would be a new kind, and that's left for later. (My call.)

### Step kinds

Project steps run once per epic. Story steps run per story, in waves, as today.

| Kind | Level | What it is | Result |
|---|---|---|---|
| `spec` | project | An agent writes the spec. | none |
| `review` | both | An agent (or several) passes the work on or sends it back to `onFail`. | review verdict |
| `split` | project | An agent splits the epic into stories and waves. | stories |
| `approval` | project | Waits for the user's OK, unless auto mode is on. | user action |
| `issues` | project | An agent writes GitHub issues. This is the only kind that gets the user's GitHub credentials, with today's command allowlist. | issues |
| `curate` | project | An agent proposes lesson and role edits at the end. | curator edits |
| `plan` | story | An agent plans the story, including how it will be proven. | plan |
| `write` | story | An agent changes code and commits. Uncommitted work is refused, as today. | optional send-back |
| `check` | story | **New.** The extension runs `command` in the story's worktree. Exit 0 passes. Otherwise the output goes to `onFail` as the failure. It is not an agent. It runs with the same timeout and the same environment as test runs, so it goes through OS isolation once that lands. | exit code and output |
| `proof` | story | An agent proves the change runs, using the plan's method. | proof |
| `pr` | story | The extension pushes the branch and opens the PR. Last story step, exactly once. | none |

The kinds have no merge step, and no file can add one.

### Example: the default file (excerpt)

```json
{
  "version": 2,
  "project": [
    { "id": "spec", "kind": "spec", "agent": "spec-planner", "sizes": ["epic"], "rounds": 3 },
    { "id": "spec-review", "kind": "review", "agent": "spec-reviewer", "onFail": "spec", "sizes": ["epic"] },
    { "id": "split", "kind": "split", "agent": "story-splitter", "sizes": ["epic"] },
    { "id": "approval", "kind": "approval", "sizes": ["small", "epic"] },
    { "id": "issues", "kind": "issues", "agent": "issue-writer", "sizes": ["epic"] }
  ],
  "story": [
    { "id": "impl", "kind": "plan", "agent": "impl-planner", "sizes": ["small", "epic"], "rounds": 3 },
    { "id": "impl-review", "kind": "review", "agent": "impl-reviewer", "onFail": "impl", "sizes": ["small", "epic"] },
    { "id": "tests", "kind": "write", "purpose": "tests", "agent": "test-writer", "rounds": 3 },
    { "id": "tests-review", "kind": "review", "agent": "test-reviewer", "onFail": "tests", "rerunTests": true },
    { "id": "code", "kind": "write", "agent": "code-writer", "tested": true, "rounds": 3, "sendBackTo": "tests-review" },
    { "id": "proof", "kind": "proof", "agent": "runtime-prover", "onFail": "code", "afterFix": "return", "rounds": 3, "sizes": ["small", "epic"] },
    { "id": "deslop", "kind": "write", "purpose": "cleanup", "agent": "deslopper", "tested": true, "onFail": "code", "sizes": ["small", "epic"] },
    { "id": "pr", "kind": "pr" }
  ]
}
```

The real default lists all fifteen steps with today's ids, agents and limits, and the curate step goes last in `project`.

### Example: a small imported workflow

```json
{
  "version": 2,
  "project": [{ "id": "approval", "kind": "approval", "sizes": ["small", "epic"] }],
  "story": [
    { "id": "plan", "kind": "plan", "agent": "planner", "sizes": ["small", "epic"], "rounds": 2 },
    { "id": "code", "kind": "write", "agent": "coder", "tested": true, "rounds": 3 },
    { "id": "lint", "kind": "check", "command": "npm run lint", "onFail": "code" },
    { "id": "review", "kind": "review", "agent": "reviewer", "onFail": "code", "rerunTests": true },
    { "id": "proof", "kind": "proof", "agent": "runtime-prover", "onFail": "code", "afterFix": "return", "sizes": ["small", "epic"] },
    { "id": "pr", "kind": "pr" }
  ]
}
```

The plan and proof steps are there because the safety rules need them. In part 2 the importer adds them when the old workflow lacks them, and tells the user why.

## Safety rules

These live in code and are checked when the file loads. A file that breaks one is refused, and the error names the step and the rule. pstack then refuses to start an epic rather than run a half-valid workflow.

1. **No merging.** No kind merges. The merge guard, the credential-free environment and the push rules are unchanged and don't read this file.
2. **Proof before the PR.** For `small` and `epic` sizes, the story list has a `plan` step and a `proof` step after it, both before `pr`. `tiny` keeps today's exemption: no plan and no proof.
3. **Proof before cleanup.** Every `purpose: "cleanup"` write step comes after the proof step. This is the user's "proof before Deslop" rule, made general.
4. **No harness without proof.** This stays inside the plan and proof kinds, unchanged.
5. **Approval before code.** For `small` and `epic`, the file has an `approval` step, and no story step past planning runs before approval. For `epic`, no story step runs at all before it, as today. For `small`, the plan step and the review steps that directly follow it run first, because the approval report is the story's plan, as the orchestrator design says. Auto mode approves only once that plan review has passed, as today. The loader checks the step exists, and the run-time gate refuses anything else before approval.
6. **Credentials only for the issues kind.** No other step gets the user's GitHub login, whatever role it names.
7. **Decisions go through the rubber duck.** This isn't a step. It stays in code.
8. **The file is never an agent's to change.** A curator proposal that touches a workflow file goes to the user as a decision, even in auto mode, like role-setting edits today. If the isolation design adds a per-project `isolation: "off"` setting, it lives in this file under the same rule.

The loader also checks that ids are unique, that every `onFail` names an earlier step of a kind that can take work back (`write`, `plan`, `spec`), that every `sendBackTo` names an earlier review step, that every agent names a role file that exists, that `pr` is the last story step, and that `rounds` is at least 1.

## Behaviour changes inside pstack

- `epic.ts`: the hard-coded table (`STAGES`) is generated from the file. `StageKey`, `StoryStage` and `Loop` become step-id strings checked against the loaded workflow. Per-kind code (applying a plan, a proof, a split, issues, curator edits, the send-back) stays as it is, keyed by kind instead of by stage name.
- Today's switches (`trackIssues`, `interrogateRisky`, `curator`) become whether the step is in the file. The `roles` and `maxRounds` maps move into the steps.
- `review.ts`, `briefs.ts`, `next.ts`, `orchestrator.ts` and the dashboard read step kinds and step ids from the loaded workflow, not fixed sets.
- An epic stores a copy of the workflow it started with. Editing the file mid-epic affects only new epics. (My call: otherwise a story could sit at a step id that no longer exists.)
- Files layer: the package default, then `~/.pi/agent/pstack/workflow.json`, then the repo's `.pi/pstack/workflow.json`. Settings merge field by field, as today. The `project` and `story` lists replace whole: a file that has one replaces that list, and a file without it inherits the list. So a repo can change `autoMode` and keep the machine's steps. (My call: today the first file found wins over the default only. Part 2 needs a machine-wide workflow that repos can tweak.)
- A file with today's `roles` or `maxRounds` keys is refused with a message that names the new format. (My call: that shape exists only on the unmerged `orchestrator` branch and in the package's own file, and this machine has no user copy, so a converter would be code nobody uses. Tests that rely on it move to the new shape.)
- The orchestrator's instructions follow the file. `skills/orchestrate/SKILL.md` stops listing the fifteen stages. It describes the step kinds and what a brief for each kind must contain. The extension adds the loaded workflow (step ids, kinds, agents, order) to the orchestrator's context. `briefs.ts` keys its facts by kind, so a brief for a step it has never seen (a lint check, a security review) gets that kind's facts. Without this, a custom workflow loads but the orchestrator is briefed on the wrong steps. (My call, from the builder check.)

## Testing

- The existing 531 tests pass against the default file. Default step ids keep today's stage names, so tests that name stages still read true.
- Loader tests: the default and the small example load; every safety rule has a file that breaks it and an error that names the rule; bad references, a duplicate id and a missing role are refused.
- State-machine tests, pure and without Pi: the small example runs a story from plan to PR; a lint check fails, sends the work to `code` and passes on the next round; `afterFix: "return"` skips straight back; a risky-only step is skipped for a story that isn't risky; a size-limited step is skipped for other sizes.
- Check step: runs in the story's worktree with the test environment, a non-zero exit fails it, and a timeout fails it with the reason.

## Left to the builder

- The exact TypeBox schema and the error text, within the rules above.
- How the generated table is built from the file, as long as the default file reproduces today's table.
- The check step's timeout (today's test timeout is the obvious choice).
- How the dashboard lays out step ids it has never seen.
