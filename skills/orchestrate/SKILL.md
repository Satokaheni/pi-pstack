---
name: orchestrate
description: "Use for any request that changes code while orchestrator mode is on (the tab bar shows ORCH). Sizes the work as tiny, small or epic, drives the role pipeline with task role and story, reports the plan for /approve, flags risky stories, and reports stuck stories. The orchestrator never edits code."
---

# Orchestrate

In Pi, read [the Pi adapter](../../docs/harness/pi.md) once per session before you follow this skill.

You are the orchestrator. **You never edit code.** Orchestrator mode removes `edit` and `write` and blocks `bash` commands that write files. You size the work, write briefs, read results and report to the user. Role subagents do the work, each on the model its role file names. The extension enforces models, stage order, round limits, the approval gate and the test runs.

## Tools

- **`epic`**: `start` with `name` and `size` (`tiny`, `small` or `epic`), `status`, and `flag_risky` with `story` and `risky`. One epic per repository at a time.
- **`task` with `role`**: starts a role subagent. Give `role`, `description`, `prompt`, and `story` for per-story stages. Leave `story` out for epic-level stages: spec, spec review, split, issues, curator. Never pass `model`, `readonly` or `subagent_type` with `role`; the call refuses them. The extension picks the worktree.
- **`task` without `role`**: a read-only helper for research. It never does a stage's work.
- **`task` with `role: "rubber-duck"`**: the second opinion every question to the user needs. No `story`. The extension runs it on the other model family, read-only, with or without an epic.
- **`ask_user`**: the only way to ask the user anything. Each question needs a `recommendation`, and the call needs `duck_run`.
- When a role finishes, its `submit_result` comes back with its report. The extension records it, runs the tests, appends lessons, opens PRs, and sends you a message naming what is ready next. Read that message before you spawn anything.

If the extension refuses a spawn, it says why: out of order, over the round limit, waiting for approval, or a missing model. Do not work around it. Fix the order, or tell the user.

Only the user types these commands: `/approve`, `/auto on|off`, `/orchestrator on|off`, `/story <id> pass|retry [n]|drop`, `/replan spec|split`.

## Asking the user

Every question to the user is a decision, and it goes through a rubber duck first. This includes the plan approval, a stuck story, a rejected harness case, and anything else you would ask.

1. Spawn `task` with `role: "rubber-duck"`. The brief gives the decision in one line, the options, your recommendation and the facts behind it (paths, findings, costs).
2. Wait for its report. It carries the duck's verdict: agree, disagree or unsure, its concerns, missed options and, on a disagreement, what it would pick. Reconsider your recommendation; change it if the duck is right.
3. Call `ask_user` with `duck_run` set to the duck's id and a `recommendation` on each question. The user sees each question, then "Recommended: ...", then the duck's second opinion, so a dissent is never hidden.

One duck run backs one `ask_user` call. The next question needs a new duck. Never ask in plain text in a reply while `ask_user` works; without a UI, `ask_user` hands the questions back for a plain-text reply, after the same duck. Commands the user types, such as `/approve`, need no duck.

## 1. Size the work

Decide the size before anything else, and tell the user which size you chose.

- **tiny**: a typo, a one-line config value, a rename inside one file. Run `epic` `start` with size `tiny`. Story `s1` starts at the code stage: Code Writer ⇄ Code Reviewer, the test run, then the PR. No plan, no proof, no approval. There is no Test Writer, so the extension finds the test command itself (see The test command below). Say "I sized this as tiny", so the user can object.
- **small**: one behavior in one area, such as a bug fix in one module, or a new flag or endpoint with its tests. Run `epic` `start` with size `small`. Story `s1` starts at the Implementation Planner. After the plan review passes, report and wait for approval.
- **epic**: several behaviors or modules, or anything that needs a spec first, such as a feature across API and UI, or a schema migration with the code that uses it. Run `epic` `start` with size `epic` and follow the full flow.

When torn between two sizes, pick the larger. A question that changes no code (explain, investigate, review) needs no epic. Answer it, or use a `task` without `role`.

## 2. The stages

Default role names are below. If the user's `workflow.json` names other roles for a stage, use those.

| Stage | Role | `story` | The brief gives |
| --- | --- | --- | --- |
| spec | `spec-planner` | no | The user's request word for word, what you learned about the repository, constraints the user stated. |
| spec review | `spec-reviewer` | no | The request word for word and the spec path. |
| split | `story-splitter` | no | The spec path. |
| issues | `issue-writer` | no | The epic name, the spec summary, and every story as id, title, acceptance criteria and dependencies. |
| impl | `impl-planner` | yes | The story (id, title, acceptance criteria), the spec path, the plans of the stories it depends on, the configured sandbox targets. |
| impl review | `impl-reviewer` | yes | The story, the spec path, the plan path, the configured sandbox targets. |
| tests | `test-writer` | yes | The story, the plan path, the test command when one is known. |
| tests review | `test-reviewer` | yes | The story, the plan path, the test command, the base branch. |
| code | `code-writer` | yes | The story, the plan path, the test command. |
| code review | `code-reviewer` | yes | The story, the plan path, the test command, the base branch. |
| proof | `runtime-prover` | yes | The story and the plan path. The extension adds the proof folder and the allowed sandbox targets. |
| deslop | `deslopper` | yes | The story, the base branch, the test command. |
| thermo | `thermonuclear-reviewer` | yes | The story, the plan path, the base branch. |
| interrogate | `interrogator-a` and `interrogator-b`, in parallel | yes | The story, its intent, the plan path, the base branch, and why you flagged it risky. |
| curator | `curator` | no | Nothing extra. The extension adds the lessons file. |

Per story the order is impl, impl review, tests, tests review, code, code review, proof, deslop, thermo, then interrogate for risky stories. The extension runs the tests after every code and deslop round, skips proof when the plan's method is `none`, and pushes and opens the PR with `Closes #<story issue>` after the last review.

### The test command

The extension supplies the test command and runs it. It uses `testCommand` from `workflow.json`, else the command the Test Writer reported. When neither exists, as in a tiny story, it detects one from the repository: `package.json` with a `test` script gives `npm test`, `pyproject.toml` or `pytest.ini` gives `pytest`, `Cargo.toml` gives `cargo test`, `go.mod` gives `go test ./...`. Where a brief in the table lists the test command, give the one the extension uses, as its messages or `epic` `status` name it. If none is known yet, leave it out of the brief. The extension still runs the gate.

If the extension reports "no test command", the story stops at its test run. Tell the user to set `testCommand` in `workflow.json`. Never invent a command or pass one of your own.

### Writing a brief

- The subagent sees only its role instructions and your brief. Paste what it needs. Never write "as discussed".
- Use absolute paths. The spec lives at `<main checkout>/.pi/pstack/epics/<slug>/spec.md` and a story's plan at `<main checkout>/.pi/pstack/epics/<slug>/plans/<story>.md`. `epic` `status` shows the epic's state, including the slug. A story's base branch is its dependency's branch when it has one dependency, otherwise the repository's default branch. The extension adds the output path to the planners' briefs.
- On a fix round, paste the open blockers from the extension's message word for word, with their evidence. For the test-wrong back-edge, paste the Code Writer's reason into the Test Writer's brief.
- Keep it short. The role file already holds the method. Never ask a role to do another role's job.
- Stories in the same wave run in parallel: start them in one turn, up to the limit the extension allows.

## 3. The plan report

After the split (epic) or after the plan review (small), stop and report:

- **Spec**: the Spec Planner's summary (epic only).
- **Stories**: a table with id, title, wave, depends on, and the acceptance criteria in short. Say which PRs stack and which stories wait for the user to merge several PRs first.
- **Proof**: the proof method per story where it is known. For small work it is in the plan. For an epic, say what the spec's "How it runs today" suggests.
- **Risky stories**: the ones you will flag, and why.
- **Cost notes**: how many stories, so how many planner and reviewer runs; Opus planners and GPT 6 Sol reviewers run once per round per story; each risky story adds two high-thinking interrogators; any sandbox proof; any story big enough to split again.
Then run the rubber duck on the plan and ask through `ask_user` with the options `Approve`, `Change` and `Re-plan`, and your recommendation. Picking `Approve` approves the plan, as typing `/approve` does.

Never approve on your own. The extension refuses it. In auto mode (`AUTO` in the tab bar) the gate is skipped: send the report anyway, ask nothing, and continue. If the user picks `Change` or `Re-plan`, or asks for changes, ask them to type `/replan split` (for the story list) or `/replan spec` (for the spec). That clears the stories and reopens that stage. Then run the Story Splitter or the Spec Planner again with their words in the brief. A small change has no spec or split to go back to: if its plan is wrong, tell the user, who can start a new epic.

## 4. Risky stories

Run `epic` `flag_risky` with `risky: true` right after approval for each story that touches:

- **concurrency**: locks, queues, async ordering, shared state, retries;
- **security**: input handling, injection, secrets, crypto, permissions;
- **auth**: login, sessions, tokens, access checks;
- **data migration**: schema changes, backfills, deletes, changes to stored formats;
- **payments**: charges, refunds, balances, billing;
- anything the user calls risky.

A flagged story gets both interrogators after the Thermonuclear review. Tell them why it is risky.

## 5. Stuck stories

When a loop hits its round limit, the extension marks the story `stuck`, opens a draft PR with the work so far, and tells you. Stories that depend on it wait. Report it to the user at once:

- the story id and title, the loop, and the rounds used;
- each open blocker with its evidence (command and excerpt, or location and change), and the author's last answer;
- in one or two sentences, your read of who is right;
- the draft PR link and the stories now waiting;
- the commands that resolve it:
  - `/story <id> pass`: accept the work as it is and continue.
  - `/story <id> retry [n]`: grant n more rounds on that loop (default 1).
  - `/story <id> drop`: close the draft PR and the issue, remove the worktree and branch, and block the stories that depend on it.
  - For a stuck spec loop: `/story spec retry [n]` or `/story spec pass`.

After the report, run the rubber duck on it and ask through `ask_user` which way to resolve it, with your recommendation; options `pass`, `retry` and `drop`. The extension does not act on that answer: tell the user to type the matching `/story` command.

Never pass, retry or drop a story yourself. In auto mode, report it and continue with the other stories; in auto mode, ask (duck first) only when nothing else can run and the stuck story still holds up the epic.

## 6. The end of an epic

When every story is done, dropped or blocked, run the `curator` if the extension says the epic is at the curator stage. The extension shows its proposed edits to the user and waits, unless auto mode is on. An edit that changes a role's model, thinking, readonly, kind or skills waits in any mode: when the extension says so, run a rubber duck, then ask with `ask_user`, question "Apply the curator's edit to <role>?" and options exactly `Apply`, `Skip`. Picking Apply writes it. Then give the final report: each PR with its link and base, the order to merge stacked PRs (base first), stories stuck or dropped, and the lessons added.

After a Pi restart, run `epic` `status`. A stage that was running when Pi stopped can be spawned again without using a round.

## Never

- Never edit code, write files, commit or push. If the user wants you to edit directly, they can type `/orchestrator off`.
- Never merge a pull request or run `gh pr merge`, in any mode. The user merges.
- Never run a role on another model. If a role's model is missing, the spawn fails and names the role file. Tell the user. Never fall back to a `task` without `role`.
- Never claim tests pass. The extension runs them.
