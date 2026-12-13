# Orchestrator mode for pi-pstack

Status: approved by the user, 2026-12-12.

## Intent

Today the main Pi agent delegates only when the user spells out every subagent. The user wants the main agent to be an orchestrator. Given a project, it should plan with the right agents, break an epic into stories, order them like a sprint (what depends on what, what runs in parallel), and run them through the user's own review workflow.

Two reasons drive it.

- **Token cost.** Each job runs on the cheapest model that can do it. Opus plans, Haiku writes code, small GPT models review. The orchestrator must never quietly use an expensive model where the config names a cheap one.
- **Cross-family review.** Anthropic models write and OpenAI models review, so one family's blind spots do not pass its own review.

The user works on a machine that cannot import files from this one. The roles and workflow therefore live in plain files the user can type or edit by hand there, and pi-pstack ships the user's setup as the default.

## Goals

- The main agent orchestrates by default. It sizes the work, writes briefs, and reads reports. It never writes code itself.
- The user's roles and workflow come from editable files, not code.
- The extension enforces the rules that protect cost and control: each role's model, the review verdict, the round limit, the approval gate, lessons-learned, and wave order.
- The orchestrator reports its plan and waits for the user's OK, unless the user turned on auto mode.
- Every failed review adds to `lessons-learned.md`, and later authors see those lessons.
- The dashboard shows the epic, each story's wave, stage and review round.

## Non-goals

- Merging pull requests. Nothing in this design merges, in any mode.
- Cursor cloud agents. Workers run locally in git worktrees.
- Issue trackers other than GitHub Issues.
- A general workflow engine. The stages below are the user's workflow. The config changes roles, models, limits and on/off switches, not the shape of the pipeline.

## Anti-goals

These count as failure even if everything technically runs.

- The orchestrator edits code or runs a role on a model other than the configured one.
- A spawn silently falls back to the parent model when the configured model is missing. Today `resolveModel` does this for the `task` tool. Roles must fail loudly instead.
- Work starts after planning without the user's OK when auto mode is off.
- A review loop that never ends, or one that fails on unproven nitpicks.
- The Curator rewrites agent instructions without the user seeing it, outside auto mode.

## Constraints

- Pi 1.10 extension API (`registerTool`, `registerCommand`, `before_agent_start`, `appendEntry`, `sendMessage`). Runs on Windows and macOS.
- pi-pstack is a public repository. Config and docs hold no secrets and no work code. The default roles describe the user's model choices, which the user is fine publishing (to confirm at approval).
- `gh` is the GitHub interface, for issues, sub-issues and PRs.
- `PSTACK_SUBAGENT_MODEL` keeps overriding every model, so tests can pin everything to Haiku 4.5.
- Windows `pi.cmd` truncates a command-line prompt at the first double quote. Live tests pass prompts without double quotes or type them inside Pi.

## Approaches considered

- **A. Instructions only.** AGENTS.md, role files and a skill, all followed by the model. Quick to build, but nothing stops the model from skipping limits, swapping models or starting early. Rejected because cost and approval would rest on model discipline.
- **B. Fixed pipeline in code.** An `/epic` command runs every stage. Predictable and cheap, but sizing, risk calls and good briefs need judgment that code does badly, and every workflow change means editing TypeScript. Rejected.
- **C. Config files plus enforcement in the extension, judgment in the orchestrator model.** Picked by the user. Roles and workflow are files. The extension owns models, verdicts, loop limits, gates, lessons and waves. The orchestrator owns sizing, briefs, risk calls and summaries.

## The workflow

```
Orchestrator sizes the work
  tiny:  Code Writer ⇄ Code Reviewer only (typo-level change)
  small: one story, skip Spec and Story Split
  epic:  full flow
  ▼
Spec Planner ⇄ Spec Reviewer                   up to 3 rounds
  ▼
Story Splitter: stories + dependencies → waves
  ▼
★ Report to the user. Wait for OK (auto mode skips the wait)
  ▼
Track Issue Writer: epic issue + one sub-issue per story
  ▼
Per story, in its own worktree, stories of a wave in parallel:
  Implementation Planner ⇄ Implementation Reviewer    up to 3 rounds
  Test Writer ⇄ Test Reviewer                         up to 3 rounds, tests first
  Code Writer ⇄ Code Reviewer                         up to 3 rounds, make tests pass
  Runtime Prover: proof it runs locally or in a sandbox (fixes go to Code Writer)
  Deslop → extension reruns tests
  Thermonuclear Reviewer (fixes go to Code Writer)    up to 3 rounds
  Interrogators, when the orchestrator flags the story as risky
  Extension pushes and opens the PR, never merges, "Closes #<story issue>"
  ▼
Curator: proposes instruction updates from lessons-learned.md
```

### Stories, waves and branches

- The Story Splitter returns stories with ids, titles, acceptance criteria and dependency ids. The extension checks the graph (unknown ids, cycles) and computes waves. Wave 1 holds stories with no dependencies.
- A story with **one** dependency branches from that dependency's branch, so its PR stacks on the dependency's PR (PR base is the dependency branch).
- A story with **several** dependencies waits until those PRs are merged into the base branch, then branches from the updated base. The dashboard shows it as "waiting on merge #12, #14". The user merges, since nothing here merges.
- At most `maxParallelStories` stories run at once (default 3). Each running story is a sequence of subagents in one worktree, so one story never has two writers at once.

### Steps the extension runs itself (builder-check call)

Running tests, pushing and opening a PR are mechanical, so the extension does them with no model and no tokens.

- **Tests.** The Test Writer's report names the test command (or `workflow.json` gives it). The extension runs it in the story worktree after the Code Writer, after Deslop, and after every fix round. A failing run sends the story back to the Code Writer and counts as a Code Writer round. The run is the gate, so no model can claim tests pass.
- **PR.** After the last review passes, the extension pushes the story branch and runs `gh pr create` with the story issue's title, a body built from the story and its review summary, and `Closes #<story issue>`. A stacked story's PR uses its dependency's branch as base.

### Stage order and back-edges (builder-check call)

- Each loop has its own round counter. Code Review rounds and Thermonuclear rounds are counted apart.
- **After a Thermonuclear fail:** Code Writer fixes, the extension reruns tests, then Thermonuclear reviews again. It does not repeat Code Review or Deslop.
- **After an Interrogator fail:** same path, with Interrogators in place of Thermonuclear, and a limit of 2 rounds.
- **One allowed back-edge:** the Code Writer may report that a test is wrong, with the reason. The orchestrator can then send the story back once to Test Writer ⇄ Test Reviewer. That counts as a test-loop round. Every other out-of-order spawn is refused.

### Interrogate stage (builder-check call)

Interrogate here is not the pstack `interrogate` skill, because that skill picks models from `pstack-models.md` and falls back silently. It is a stage with two reviewer roles from different families, `interrogator-a` (anthropic/claude-sonnet-5) and `interrogator-b` (openai/gpt-6-sol). They run in parallel, follow interrogate's brief ("break this change, prove each finding with a run"), and call `submit_review`. Any proven blocker fails the stage and the fix goes to the Code Writer, as above.

### Stuck stories (builder-check call)

When a loop hits its limit, the story becomes `stuck`. The extension opens a **draft** PR with the work so far and the open findings, so the user can look at it. Stories that depend on it wait. The orchestrator reports it to the user, and these commands resolve it:

- `/story <id> pass` overrides the verdict and continues.
- `/story <id> retry [n]` grants n more rounds (default 1) on that loop.
- `/story <id> drop` closes the draft PR and the issue, removes the worktree and branch, and marks dependents `blocked` until the user drops or re-plans them.

### Runtime proof (user requirement)

Passing tests are not enough when the project can actually run. Before Deslop, the story must show it running.

- **The method is decided in planning, not at the end.** Every implementation plan names one proof method, and the Implementation Reviewer checks it:
  - `local`: run it on this machine, for example `podman compose up` for an agent service or a frontend, then exercise the story's behavior (a request, a CLI call, a page load with a screenshot).
  - `sandbox`: run it in a named sandbox, for example a Databricks job or notebook in a sandbox workspace.
  - `none`: the change cannot run outside production, for example a Slack integration. The plan must say why, and the reviewer must agree.

  Because of this, a prover cannot decide late that something "can't run".
- **`local` means the project's existing way to run.** That is its compose files, dev server, scripts or CLI, as they are. Writing new code so that something can run locally is not `local`. It is a harness, and the next section governs it.
- **Runtime Prover role** (worker, anthropic/claude-sonnet-5, medium, **read-only**). Getting a stack up and poking it takes judgment, so it does not run on Haiku. It cannot edit the repository. Its only writes are artifacts under the proof folder. It runs the plan's method in the story worktree, then calls `submit_proof` with: the method, each command and its output, the behavior checked against the acceptance criteria, and paths to artifacts (logs, screenshots). Artifacts are saved under `.pi/pstack/epics/<slug>/proof/<story>/`.
- **Pass or fail.** The proof fails if the stack will not start or the behavior does not match the acceptance criteria. A failure goes to the Code Writer, then the extension reruns tests, then the proof runs again. It has its own counter, up to 3 rounds, and then the story is stuck.
- **Sandboxes are named, never guessed.** `workflow.json` lists the allowed sandbox targets, such as a Databricks CLI profile name. The prover may use only those. It uses credentials the CLI already has and never reads, prints or passes secrets. A sandbox method with no configured target counts as `none`, and the gate asks the user.
- **Cleanup.** The prover tears down what it started (`podman compose down`), so parallel stories do not collide on ports. Stories that need the same ports run one at a time. The plan declares the ports, and the scheduler holds a story until its ports are free.
- **The PR carries the proof.** The PR body gets a "Runtime proof" section with the method, the key output and the artifact list. `none` shows its reason.

### No harness without proof (user requirement)

Agents tend to build harnesses nobody needs, such as a fake Slack server so a Slack change "runs locally". That costs tokens, adds code to review, and proves only that the fake works.

- **What counts as a harness.** Any new code or config whose purpose is to make something runnable or observable that the project cannot run as it is. Examples: a fake or emulated external service (Slack, a payment API), a stand-in server, a new compose service for a system that has no local version, a test runner or driver for the whole app, or shims that bypass real integrations. Ordinary test doubles inside unit or integration test files, written by the Test Writer, are not harnesses.
- **The default is no harness.** If the existing run path or a named sandbox cannot exercise the change, the proof method is `none` with a reason. The Slack case is `none`.
- **A harness needs a case in the implementation plan, made before any code.** The plan's Harness section states:
  1. what the harness is and what it simulates,
  2. proof that the existing run path and every configured sandbox cannot exercise the change (the commands tried and their output, or the specific missing capability),
  3. why `none` is not acceptable for this story, meaning what risk goes unchecked without it,
  4. its size and where it lives.

  The Implementation Reviewer must accept the case with the same proof rule as any finding. Without an accepted case, the plan has no harness.
- **Unplanned harness code fails review.** The Code Reviewer and the Thermonuclear Reviewer treat harness code that the accepted plan does not list as a proven blocker. The proof is the file path and the plan's missing entry. The Runtime Prover is read-only, so it cannot build one either.
- **Lessons.** Each rejected harness case and each unplanned-harness blocker goes into `lessons-learned.md`, like any failed review. The Curator can then tighten the planners' instructions.

### Small and tiny work

A **tiny** change (a typo, a one-line config value, a rename inside one file) goes straight to Code Writer ⇄ Code Reviewer, then tests and the PR. It skips the planners, runtime proof, Deslop and Thermonuclear, and it needs no approval. The orchestrator says it sized the change as tiny, so the user can object.

When the orchestrator sizes a request as small, it makes one story from the request and starts at the Implementation Planner. The approval gate still applies: the report is the single story and its plan summary.

### Auto mode

- `/auto on` and `/auto off` set it for the session. The tab bar shows `AUTO` while it is on. A project can default it in config.
- Auto mode skips the plan approval and the Curator's confirmation. It skips nothing else. It never merges, and it still stops when a review loop hits its limit.

### Decisions go through a rubber duck (user requirement)

Whenever the orchestrator needs a decision from the user, it brings a recommendation, and before it asks, it talks the decision through with a subagent from the other model family. This covers plan approval, stuck stories, a rejected harness case, and any other question to the user.

- **Rubber Duck role.** It is a read-only worker. The orchestrator sends it the decision, the options, its recommendation and the facts behind it. The Rubber Duck questions the reasoning, names options or risks that were missed, and returns `agree`, `disagree` or `unsure`, with its concerns, missed options and, when it disagrees, the recommendation it would make.
- **Other family, picked by the extension.** `workflow.json` maps the orchestrator's provider to a duck role: an `anthropic` orchestrator gets `rubber-duck-openai` (openai/gpt-6-sol, medium), and an `openai` orchestrator gets `rubber-duck-anthropic` (anthropic/claude-opus-5, medium). If the configured duck has the same provider as the orchestrator, the spawn fails with a message naming the fix.
- **Enforced at `ask_user`.** In the main session, `ask_user` requires a `recommendation` for each question and the id of a finished Rubber Duck run that started after the previous question. Without one, the call is refused and tells the orchestrator to run the duck first. The extension appends the duck's verdict to what the user sees, for example "Second opinion (gpt-6-sol): disagrees. It would pick B, because ...", so a dissent is never hidden.
- **The plan report is a decision.** At `awaiting approval`, the orchestrator runs the duck on the plan and asks through `ask_user` with the options Approve, Change and Re-plan, and its recommendation. `/approve` still works when the user types it directly.
- **Auto mode** makes no plan decision, so it needs no duck for approval. Anything auto mode still has to ask the user, such as a stuck story it cannot route around, goes through the same rule.
- Plain-text questions in a reply cannot be enforced. The orchestrator's instructions say to ask only through `ask_user`.

### Review loops

- A reviewer ends its run by calling `submit_review` (a tool that exists only in reviewer roles) with `verdict` (`pass` or `fail`) and `findings`. Each finding has a title, a severity (`blocker` or `note`), `proven` (true or false), and evidence (the command it ran and the output).
- The extension enforces the interrogate rule. A `fail` needs at least one proven blocker. A `fail` without one is recorded as `pass` with notes, and the orchestrator is told why.
- **Proof is checked, not trusted, where it can be (builder-check call).** For Test, Code and Interrogator reviews, a proven blocker must carry a command. The extension reruns it in the story worktree with a 120-second timeout. The finding stays proven only if the rerun fails the same way: a non-zero exit, or output containing the excerpt the reviewer quoted. Otherwise it becomes a note. Spec, Implementation and Thermonuclear findings have nothing to run, so for them proven means the finding names the exact section, or file and lines, and the required change.
- On a valid `fail`, the extension appends each proven blocker to `lessons-learned.md` and hands the findings to the author's next round.
- A loop stops after `maxRounds` failing rounds (default 3). The story is marked `stuck`, and the orchestrator must report the disagreement to the user. In auto mode it then continues with other stories.
- The Thermonuclear Reviewer is not adversarial about behavior. Its findings are structural, so for it `proven` means "names the file and lines and the change". The same tool and limit apply.

### Lessons learned

- Location: `<main checkout>/.pi/pstack/lessons-learned.md`, never in a story worktree, so parallel stories all read and write one file and no PR carries lesson edits (builder-check call). The extension appends to it, so parallel writes are serialized in one process. The same folder holds `epics/<slug>/` with the state, the spec and the story list.
- `.pi/pstack/` starts out gitignored (the extension adds the line to `.git/info/exclude`, which touches no tracked file). It stays local to the user's machine, like a work notebook. A user who wants lessons shared can commit the file themselves.
- Each entry has the date, the story, the author role that made the mistake, the reviewer role, the finding title and its evidence.
- When the extension starts an author role, it appends that role's most recent lessons (default 10) to the brief.
- The Curator runs at the end of an epic. It reads the lessons and proposes edits to role instruction files as a diff. Outside auto mode it shows the diff and waits. It writes to the user copy, `~/.pi/agent/pstack/agents/<role>.md`, copying the package default there first if needed. It never writes into the work repository or the package (builder-check call). So improved instructions carry across projects, and nothing the Curator writes lands in a work PR.

## Configuration

### Role files

One Markdown file per role. Frontmatter holds the settings, the body holds the instructions.

```markdown
---
name: code-writer
description: Writes code for one story from its implementation plan, BDD style
model: anthropic/claude-haiku-4-5
thinking: off
readonly: false
kind: author        # author | reviewer | worker
skills: []          # pstack skills the role reads before working, e.g. [deslop]
---
You write the code for one story...
```

- Lookup order, first found wins per role name: `<repo>/.pi/pstack/agents/`, then `~/.pi/agent/pstack/agents/`, then `<pi-pstack>/agents/`.
- `model` must be a full `provider/id`. If Pi cannot run it, the spawn fails with a message naming the role and the model. No fallback.
- The existing `poteto-agent` and `comment-sicko` personas stay as they are.

### Default roles

| Role | Kind | Model | Thinking |
| --- | --- | --- | --- |
| spec-planner | author | anthropic/claude-opus-5 | high |
| spec-reviewer | reviewer | openai/gpt-6-sol | high |
| story-splitter | worker | anthropic/claude-sonnet-5 | medium |
| impl-planner | author | anthropic/claude-opus-5 | high |
| impl-reviewer | reviewer | openai/gpt-6-sol | high |
| test-writer | author | anthropic/claude-haiku-4-5 | off |
| test-reviewer | reviewer | openai/gpt-5.4-mini | medium |
| code-writer | author | anthropic/claude-haiku-4-5 | off |
| code-reviewer | reviewer | openai/gpt-5.4-mini | medium |
| deslopper | worker | anthropic/claude-sonnet-5 | medium |
| thermonuclear-reviewer | reviewer | anthropic/claude-sonnet-5 | high |
| interrogator-a | reviewer | anthropic/claude-sonnet-5 | high |
| interrogator-b | reviewer | openai/gpt-6-sol | high |
| runtime-prover | worker | anthropic/claude-sonnet-5 | medium |
| rubber-duck-openai | worker | openai/gpt-6-sol | medium |
| rubber-duck-anthropic | worker | anthropic/claude-opus-5 | medium |
| issue-writer | worker | anthropic/claude-haiku-4-5 | off |
| curator | worker | anthropic/claude-sonnet-5 | medium |

Thinking levels are the builder's starting call. The user tunes them in the files.

### Workflow file

`workflow.json`, looked up in the same three places as roles, with the same first-found rule. It is JSON because Node parses it without a dependency, and the extension validates it with TypeBox and names the bad field in its error. It holds:

- the role for each stage, so a user can swap in a different role file,
- `maxRounds` per loop,
- `sandboxes`: the named targets the Runtime Prover may use (for example `{ "databricks": ["dev-sandbox"] }`),
- `maxParallelStories`,
- `autoMode` default,
- the test command, or `"detect"` to let the Test Writer report it,
- switches: `trackIssues` (on), `interrogateRisky` (on), `curator` (on).

## Extension changes

- **`task` gains `role`.** With `role`, the model, thinking, readonly flag and instructions come from the role file, and the call rejects `model`, `readonly` and `subagent_type`. Without `role`, `task` works as today, for one-off helpers.
- **`epic` tool, orchestrator only.** It records the epic and its state in `<repo>/.pi/pstack/epics/<slug>/state.json`, so a restarted session picks it up. Actions: `start` (name, size), `set_stories` (validates the graph, returns the waves), `ready` (stories whose dependencies are done, within the parallel limit), `stage_done` (a story moves to its next stage), `flag_risky`, `status`. Every role spawn for a story goes through the state, so the extension can refuse a spawn that is out of order, over the round limit, or before approval.
- **Approval gate.** `/approve` (or a yes in `ask_user` that the extension issues itself) marks the epic approved. The orchestrator cannot approve on its own. Per-story roles and the issue writer refuse to start before approval unless auto mode is on.
- **`submit_review` tool,** registered only in reviewer-role subagents. Its result travels back with the subagent's report.
- **Orchestrator mode is on by default, with a switch (user decision).** While it is on, the main session's `edit` and `write` tools are removed with `setActiveTools`, and its `bash` calls that write files are blocked through `tool_call`. The orchestrator can read, search, run read-only commands, and talk. A `task` call without `role` runs read-only. `/orchestrator off` restores normal Pi for the session, and `/orchestrator on` turns it back on. The tab bar shows `ORCH` while it is on. Subagent sessions are never in orchestrator mode.
- **Orchestrator instructions.** In the main session, `before_agent_start` adds an orchestrator section. It says the agent orchestrates and never edits code, how to size work, and to read `<pstack>/skills/orchestrate/SKILL.md` for any request that changes code. The new `orchestrate` skill holds the full procedure: brief templates per role, what goes in the plan report, risk criteria for interrogate, and how to report a stuck story. Unlike `poteto-mode`, the model may load it on its own.
- **Dashboard.** The tab bar shows the epic name, phase (`planning`, `awaiting approval`, `wave 2/3`, `done`) and `AUTO`. The Agents tab groups subagents by story and shows each story's wave, stage and review round, such as `code review 2/3`. A stuck story is shown in the warning color.
- **Bundled skills.** `deslop` and `thermo-nuclear-code-quality-review` are copied from `cursor/plugins` `cursor-team-kit` (MIT, Cursor), with credit in the README and their license notice.

## GitHub Issues

- The Issue Writer reads `.github/ISSUE_TEMPLATE/` when it exists and follows it. It creates one epic issue and one issue per story, then attaches each story as a sub-issue of the epic through `gh api` (the sub-issues REST endpoint). Story issue numbers go into the epic state.
- Each story's PR body says `Closes #<story issue>`. The PR base is the dependency's branch for a stacked story, otherwise the base branch.

## Testing

- **Unit tests** with the existing jiti harness: role and workflow parsing with bad input, model resolution failing loudly, the dependency graph (cycles, unknown ids, waves), the gate refusing spawns before approval and past the round limit, the unproven-fail rule, lessons append and injection, state reload, orchestrator mode blocking edits and lifting with `/orchestrator off`, the proof method required in plans, `none` needing a reason, a harness refused without an accepted case in the plan, the Runtime Prover being read-only, and sandbox targets limited to the configured names.
- **One live run** on Haiku 4.5 with `PSTACK_SUBAGENT_MODEL` pinned, on a scratch GitHub repository the user names: a 2-story epic where story 2 depends on story 1. Story 1 includes a tiny local server so the Runtime Prover has something to start. It checks the plan report, the gate, the runtime proof in the PR body, issues and sub-issues, two stacked PRs, one forced review failure and its lesson, and the dashboard. The run closes its issues and PRs afterward.
- Real model choices (Opus, GPT 6 Sol and the others) are not exercised in tests. They are checked only for availability, so they cost nothing.

## Left to the builder

- File layout inside `extensions/pstack/` and how state is serialized.
- Exact brief templates in the `orchestrate` skill, within the stages and rules above.
- The heuristics for "small", and the risk criteria for interrogate (a starting list is concurrency, security, auth, data migration and payments).
- How the dashboard lays out story groups, within the tab layout that exists.
