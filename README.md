# pi-pstack

[pstack](https://github.com/cursor/plugins/tree/main/pstack)'s skills ported to the [Pi](https://pi.dev) agent harness. It adds parallel subagents and a live dashboard that shows what every subagent is doing.

It also includes a setup script that installs Pi with the rest of this harness on a new machine.

## Set up a new machine

Windows (PowerShell):

```powershell
git clone https://github.com/Satokaheni/pi-pstack.git
powershell -ExecutionPolicy Bypass -File pi-pstack\setup\install.ps1
```

macOS or Linux:

```sh
git clone https://github.com/Satokaheni/pi-pstack.git
sh pi-pstack/setup/install.sh
```

The script is safe to run again. It installs:

| Piece | What it does |
| --- | --- |
| [Pi](https://pi.dev) | The agent harness. Uses the official installer, which also installs Node.js 22.19+ if it's missing. |
| pi-pstack (this repo) | 58 pstack skills plus `orchestrate`, `deep-research`, `deslop`, `thermo-nuclear-code-quality-review`, `domain-modeling` and `grilling`, the orchestrator and its default roles, the `task` subagent tool, `todo`, `notes`, `ask_user`, and the Chat / Agents dashboard. |
| [pi-tuck](https://www.npmjs.com/package/pi-tuck) 1.18.1 | Compacts long sessions without calling a model. |
| [pi-codegraph](https://www.npmjs.com/package/@henryqw/pi-codegraph) 0.10.0, with the CodeGraph CLI 1.6.7 | A code graph for each worktree, so agents find code without grepping. It asks before it indexes a repo. |
| [pi-web-access](https://www.npmjs.com/package/pi-web-access) 0.48.0 | Searches the web (through Exa, no key needed) and reads pages, for [`deep-research`](#deep-research). Search terms leave your machine. |
| [agentmemory](https://www.npmjs.com/package/@agentmemory/agentmemory) 0.9.35 | Local memory across sessions. Runs on localhost and needs no API key. |

After the script finishes:

1. Start the agentmemory daemon. It doesn't start on boot: `npx -y @agentmemory/agentmemory@0.9.35`
2. Add a model provider: `pi auth login anthropic --api-key`
3. Open a new terminal and run `pi`.

To get only the pstack package: `pi install git:github.com/Satokaheni/pi-pstack`

After you update pstack, restart Pi. `/reload` keeps the running session's pstack code, so a fix (a safety fix included) applies only after a restart. `/reload` still refreshes skills, agent files and project context, and running subagents pick them up: see [Resume and refresh](#resume-and-refresh).

## The dashboard

When a subagent starts, a tab bar appears on the top line of Pi:

```
 Chat   Agents  2 running · 1 PR ready · $0.08                       alt+a switch
```

Press `alt+a` or run `/agents` to open the **Agents** tab. It shows each subagent's playbook step, progress bar, model, elapsed time, [time left](#time-left), cost, branch and report headline. A subagent shows **PR ready** with its link once it opens a pull request and finishes. pstack checks the PR with `gh` every minute, so it switches to **PR closed** or **PR merged** when that happens on GitHub. The link is clickable: click it in Pi's default fullscreen mode, or ctrl+click it in regular mode.

| Key | Agents tab |
| --- | --- |
| `↑` `↓` | Select a subagent |
| `enter` | Open its full report |
| `s` | Stop it |
| `c` | Clear finished subagents |
| `esc` or `alt+a` | Back to Chat |

### Time left

A running subagent shows how long its whole task still takes, such as `~15–25 min left`. For a bug fix that covers finding the cause, planning and fixing, not only the current step. The subagent says how many turns it still needs, and says so again when it learns something. pstack turns that into time by how long its usual turn takes, so one long wait for a helper or a test run does not upset it. When the estimate changes a lot, the reason is shown, such as `↑ cause is in two modules`.

In orchestrator mode one task is many runs, so each story's heading shows the time left of the story, and the tab bar that of the epic. The low end assumes that every remaining step passes the first time. The high end assumes that each remaining check fails once. Time spent waiting for you is left out: an approval, a merge or a stuck story. In a window that only watches an epic, the running step counts in full until the story moves on.

It is a guess, and early guesses are rough. It starts as `estimating…`, and a run past its estimate shows `taking longer than expected`. A story shows nothing until at least one role run has finished on this computer. Estimates get better as runs finish: pstack keeps how long each took, and how far off its estimate was, in `~/.pi/agent/pstack/timings.jsonl`. The file has numbers and the names of steps, agents, models and pstack's own playbooks, but no task text or paths. pstack trims it to the last 500 lines when it starts and finds more than 1,000. Delete it to start over.

`/dashboard tabs|side|above` changes the layout. `side` is a panel at the top right, and `above` is rows above the input. `PSTACK_DASHBOARD` sets the default layout.

## The orchestrator

By default the main Pi agent is an orchestrator. When you ask for a code change, it sizes the work, plans it with role subagents, splits an epic into stories, orders them in waves, and runs each story through review loops. Each role runs on the model its role file names, so cheap models write the code and a model from another family reviews it. The orchestrator never edits code itself, and nothing in pstack ever merges a pull request. You merge. See [Merging stays with you](#merging-stays-with-you) for how pstack keeps agents from merging and what it cannot promise.

The default flow (a [workflow file](#workflow-file) can change it):

1. **Size.** Tiny work (a typo, a one-line value) goes straight to Code Writer and Code Reviewer. Small work is one story. An epic gets the full flow.
2. **Spec.** Spec Planner and Spec Reviewer, up to 3 rounds. Then the Story Splitter returns stories and dependencies, and pstack orders them in waves.
3. **Approval.** The orchestrator reports the plan and asks you to approve it (or type `/approve`).
4. **Issues.** An epic issue on GitHub, with one sub-issue per story.
5. **Stories.** Each story runs in its own worktree, and the stories of a wave run in parallel: plan and review, failing tests and review, code and review, runtime proof, deslop, a thermonuclear code quality review, and two interrogators for risky stories. Each loop stops after 3 failing rounds. pstack runs the tests itself after every code change.
6. **PR.** pstack pushes the branch and opens the PR with `Closes #<story issue>`. A story with one dependency stacks its PR on that story's PR.
7. **Lessons.** Every failed review adds to `.pi/pstack/lessons-learned.md`, and later authors see those lessons. At the end the Curator proposes edits to role instructions.

| Command | What it does |
| --- | --- |
| `/approve` | Approves the reported plan, so the stories start. |
| `/auto on\|off` | Auto mode skips the plan approval and the Curator's confirmation for this session. It skips nothing else: a Curator edit that changes a role's model, thinking, readonly, kind or skills still waits for you. The tab bar shows `AUTO`. |
| `/orchestrator on\|off` | Orchestrator mode is on by default: the main session keeps only read-only tools, `bash` without writes, and its own tools (`task`, `epic`, `todo`, `notes`, `ask_user`, `save_report`), plus any you list in `orchestratorAllowTools`. Off gives you normal Pi for this session. The tab bar shows `ORCH` while it is on. While it is on, this session's `bash` and `powershell` run without your GitHub credentials. In every mode and session, pstack refuses the commands it recognizes as merging a PR or deleting a remote branch (best effort; see below). |
| `/curator-history` | Lists the Curator's edits to your role files, newest first: id, time, role, epic and a one-line reason. |
| `/curator-undo <id>` | Puts a role file back as it was before that Curator edit (an edit that created your copy removes it, so the packaged role applies again). With no id it lists the last 10 edits. The undo is recorded too, so you can undo it. |
| `/story <id> pass\|retry [n]\|drop` | Resolves a stuck story: accept it as it is, grant n more rounds (default 1), or drop it and block the stories that depend on it. |
| `/story spec retry [n]\|pass` | The same for a stuck spec loop. |
| `/replan spec\|split` | Sends an epic's plan, while it awaits approval, back to the spec or the story split. Its stories are cleared. |

**Undoing Curator edits.** Before pstack writes a Curator edit to `~/.pi/agent/pstack/agents/` (including one you approved later with Apply), it saves the file as it was before and after, the epic and the Curator's one-line reason in `~/.pi/agent/pstack/curator-history/`. If that cannot be saved, the edit is not written. If the role file itself cannot be written, pstack says why and takes the entry back out, for an edit and for an undo. The newest 100 edits are kept. `/curator-undo` restores the earlier file straight away when the file is still as the edit left it. If you or something else changed it since, pstack shows what would change and asks first; with no UI it refuses and leaves the file alone.

**Rubber duck.** Before the orchestrator asks you anything, it talks the decision through with a read-only Rubber Duck from the other model family (`rubberDuck` in `workflow.json`: an Anthropic orchestrator gets `rubber-duck-openai`, an OpenAI one `rubber-duck-anthropic`). `ask_user` refuses a question without a recommendation and a finished duck run since the last question, and each question shows the recommendation and the duck's verdict, such as "Second opinion (gpt-6-sol): disagrees. It would pick: B.", so a dissent is never hidden. Commands you type need no duck.

A story that hits its round limit is stuck. pstack opens a draft PR with the work so far, and the orchestrator tells you the open findings and these commands.

**Runtime proof.** Each story's plan picks how to show that it runs: `local` (the project's existing way to run, as it is), `sandbox` (a target listed in `workflow.json`), or `none` with a reason. No agent builds a harness, such as a fake Slack server, unless the plan proves the existing run path and sandboxes cannot exercise the change and the reviewer accepts it. Unplanned harness code fails review.

### Merging stays with you

pstack guards against agents merging pull requests or deleting remote branches by accident, in two layers. Neither layer stops an agent that deliberately works around it, because agents run as you; the GitHub ruleset below is the stronger check.

1. **No credentials.** Every subagent, and the main session's `bash` and `powershell` while orchestrator mode is on, runs without your GitHub credentials: no `GH_TOKEN` or `GITHUB_TOKEN`, `gh` pointed at an empty config folder, git's credential helper cleared, and no ssh for git. pstack pushes story branches, opens PRs and creates the issue writer's issues itself, with your credentials.
2. **A command guard.** In every session and mode, pstack refuses the commands it recognizes as a merge or a remote branch deletion: `gh pr merge`, GraphQL merge and ref mutations, pushes that delete, prune or write a branch other than a `pstack/` story branch, aliases, shells reading their program from stdin, interpreter one-liners and web calls to the GitHub API that merge, and any tool whose name says it merges or deletes a branch. It also refuses commands that name the credential environment variables or reset the environment, `git -c` and `git config` settings beyond display and identity, and `gh` or `git` calls whose command or options sit in a shell variable. No agent runs `git push` in any form: pstack pushes story branches itself. With orchestrator mode off your own session may push, checked in the repository git runs in (after `cd`, `-C`, `--git-dir` and `--work-tree`): not while that repository's git config maps pushes (`remote.*.push`, `remote.*.mirror`, `push.default`), not to its base branch, which is `origin/HEAD` when it is set, and not when pstack cannot tell which repository that is.

pstack's own git and gh calls, which do hold your credentials, run with a fresh, randomly named, empty hooks folder each time (if anything appears in it during a call, pstack runs no more credentialed calls until you restart Pi), no fsmonitor, only the credential helpers your git config had when Pi started (URL-scoped ones included), and an explicit push refspec with `--no-verify`. They refuse to run while the repository's own git config sets a hook path, fsmonitor, filter, include or other command, and, for pushes and `gh`, a credential helper, an ssh command, a URL rewrite or a push refspec, or while `origin` is not a network URL. pstack also records your global, XDG and system git config, `~/.ssh/config` and `gh`'s `config.yml` when Pi starts. If any of them changes, it runs no credentialed call until you check the change and restart Pi.

Both layers are best effort. The credential-free environment is a set of environment variables, so code that can undo them can get your credentials back. The guard reads command text, and an agent that can write a file can write a script it cannot read, and that script can undo the environment. Credentials can still be reachable in ways pstack does not control, such as a token inside a remote URL or a credentials file an agent reads directly. With orchestrator mode off, the main session keeps your credentials, because you drive it.

### Guarantee: GitHub ruleset

The local guard stops accidental and naive merges: an agent that runs `gh pr merge`, pushes to `main`, or deletes a branch because it thought that was the next step. It does not stop a deliberately evasive agent, because agents run as you, on your machine, and anything you can do from a shell they can find a way to do. The guarantee has to come from GitHub, and it is only as strong as the credentials on this machine:

- **Any token with admin rights on the repository can merge through a bypass, or edit and delete the ruleset.** The `gh` login and the Git Credential Manager login normally have those rights: they are broad OAuth tokens, and you are the admin of your own repositories.
- **A ruleset on the default branch covers only the default branch.** Other remote branches, story branches included, can still be deleted or force-pushed.
- **Rulesets on private repositories need a paid plan** (GitHub Pro or higher).

The strongest setup without OS isolation:

1. **Replace the `gh` and Git Credential Manager logins on this machine with a fine-grained personal access token.**
   - Create it on GitHub under **Settings → Developer settings → Personal access tokens → Fine-grained tokens**, limited to the repositories pstack works in.
   - Give it **Contents**, **Pull requests** and **Issues** read and write, and **Metadata** read. Give it **no Administration** and **no Workflows**. Without Administration it cannot change rulesets or repository settings; without Workflows it cannot change `.github/workflows`.
   - Run `gh auth logout`, remove GitHub from Git Credential Manager (in Windows Credential Manager, the `git:https://github.com` entries), then `gh auth login --with-token` with the new token and `gh auth setup-git` so git uses it too.
2. **Add a ruleset with an empty bypass list** to each repository pstack works in:
   1. Open the repository's **Settings → Rules → Rulesets → New ruleset → New branch ruleset**.
   2. Name it, set **Enforcement status** to **Active**, and under **Target branches** add **Include default branch**.
   3. Turn on **Restrict deletions**, **Require a pull request before merging** with **Required approvals** set to 1, and **Block force pushes**.
   4. Leave the **Bypass list** empty, and save.
3. **Add a second collaborator account** with Write access. It approves your PRs in the browser. Its credentials never touch this machine: no git, `gh`, environment variable or saved browser session for it here.
4. **Keep "Allow GitHub Actions to create and approve pull requests" off**, in **Settings → Actions → General**, so a workflow cannot approve for you.

Why it works: pstack opens every PR under your login, and GitHub does not let you approve your own pull request. So a PR can merge only after the second account approves it, and the token on this machine can neither approve, bypass, nor change the ruleset. You merge from the PR page once it is approved.

Not verified, so check before you rely on them:
- **Whether a role bypass still applies to a non-admin fine-grained token.** If you would rather add the **Repository admin** role to the bypass list **For pull requests only** than use a second account, try `gh pr merge --admin` with the token once on a throwaway repository with the same ruleset. If it merges, use the second account.
- **Whether a deletion rule on all branches (`~ALL`) blocks GitHub's automatic deletion of head branches after a merge.** Add one if you want story branches protected too, and check what happens to the branch of the next merged PR.

What still remains: your own browser session on this machine, which a deliberate agent could reach. Container isolation, described next, closes more of this: agents run in a container that holds no GitHub, git or SSH credentials.

The same ruleset from the command line, if you prefer (pstack never runs this; you do, with a login that has admin rights, before you switch this machine to the fine-grained token):

```bash
gh api -X POST repos/{owner}/{repo}/rulesets --input - <<'EOF'
{
  "name": "pstack: pull requests only",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
      "required_approving_review_count": 1,
      "dismiss_stale_reviews_on_push": false,
      "require_code_owner_review": false,
      "require_last_push_approval": false,
      "required_review_thread_resolution": false
    } }
  ],
  "bypass_actors": []
}
EOF
```

### Roles and workflow files

Each role is a Markdown file in `agents/`. The frontmatter sets `model` (a full `provider/id`), `thinking`, `readonly`, `kind` and `skills`, and the body holds the instructions. `workflow.json` lists the steps each epic and story runs, with the role for each step and its round limit (see [Workflow file](#workflow-file)). It also sets `maxParallelStories`, the `autoMode` default, the test command, the allowed `sandboxes`, `orchestratorAllowTools` (extra tools, such as read-only MCP tools, the orchestrator may use), and `rubberDuck` (the duck role for each orchestrator provider).

pstack looks for roles and `workflow.json` in three places:

1. `<repo>/.pi/pstack/`
2. `~/.pi/agent/pstack/`
3. this package

For a role, the first one found wins. `workflow.json` files layer instead: see [Workflow file](#workflow-file).

To change a role's model, copy its file, such as `agents/code-writer.md`, to `~/.pi/agent/pstack/agents/code-writer.md` and edit `model:` and `thinking:`. If Pi cannot run that model, the spawn fails with a message naming the role and the model. It never falls back to another model. `PSTACK_SUBAGENT_MODEL` still overrides every role.

| Role | Model | Thinking |
| --- | --- | --- |
| spec-planner, impl-planner | anthropic/claude-opus-5 | high |
| spec-reviewer, impl-reviewer, interrogator-b | openai/gpt-6-sol | high |
| rubber-duck-openai | openai/gpt-6-sol | medium |
| rubber-duck-anthropic | anthropic/claude-opus-5 | medium |
| test-writer, code-writer, issue-writer | anthropic/claude-haiku-4-5 | off |
| test-reviewer, code-reviewer | openai/gpt-5.4-mini | medium |
| thermonuclear-reviewer, interrogator-a | anthropic/claude-sonnet-5 | high |
| story-splitter, runtime-prover, deslopper, curator | anthropic/claude-sonnet-5 | medium |

Epic state and lessons live in `.pi/pstack/` in the main checkout. pstack adds that folder to `.git/info/exclude`, so it stays on your machine.

## Resume and refresh

pstack saves each subagent's conversation, so a restart or a reload doesn't lose its work.

- **What is saved.** On the host, each conversation is `<main checkout>/.pi/pstack/sessions/<id>.jsonl`. In a container it is `/work/.pstack/sessions/`. The run record is `.pi/pstack/runs.json`.
- **Main session.** Pi's `/resume` and `pi --continue` bring back the main conversation. pstack handles the subagents.

### After Pi quits

When Pi quits, a running subagent is cut off. It isn't dismissed, and for an epic role the quit never counts as a failed run. On the next start, pstack offers each cut-off subagent with three choices: continue, dismiss or later. A role whose story has moved past its step is offered only dismiss or later.

- Continue starts it again from its saved conversation, with the same id, model and environment.
- Dismiss gives it up. For an epic role, the orchestrator is told, and it can start a fresh one. An own container run's edits come back to your checkout first.
- Later leaves it cut off. Esc means later.

Nothing is continued automatically. Only the window that drives the epic is offered its roles. Your own runs (not epic roles) are offered only in the conversation that started them.

A story waits on its cut-off role. Its next steps say `waiting on your choice for the cut-off <role> on <story>: run /resume-agents`.

With no UI, or in auto mode, epic roles are dismissed so the epic keeps moving. Own runs stay cut off. Cut-off rubber ducks are always dismissed at startup, because their question is gone.

If Pi quits after one of your own container runs ended but before its work reached your repo, pstack finishes that when you next open the conversation in a container session, and the result arrives as a report. If it fails, pstack says why and tries again the next time, or at `/resume-agents`. Until then the work stays in the container's volume, and it is never pruned.

If `runs.json` or a role file can't be read, pstack dismisses nothing and warns you. Repair the file or delete it, then run `/resume-agents`. If an epic's `state.json` can't be read, its cut-off roles keep waiting too, and pstack offers them once it can read the file again.

### Follow-ups

The main session can send a message to a subagent it started once that subagent has finished. It calls `task` with `followUp` set to the run's id and the message as `prompt`. The subagent continues its saved conversation under the same id, with the same agent, model, folder and place (host or container), and its answer arrives as a new report. A container run brings back only what changed since its last report. Only the conversation that started a run can follow it up. A running subagent can't take a follow-up, and one whose work is still coming back to your repo counts as running. Neither can an epic role, a rubber duck, or a run that was cut off (use `/resume-agents`) or dismissed. Subagents can't send follow-ups.

### Commands

| Command | What it does |
| --- | --- |
| `/resume-agents` | Offers the cut-off subagents again, at any time. |
| `/reload` | Refreshes running subagents (below), along with Pi's own reload. |
| `/refresh` | Does the same as `/reload`. |

### Refresh

`/reload` and `/refresh` mark each running subagent that saves its session. A marked subagent shows `refresh pending` on the dashboard. At its next safe break it stops and continues from its saved conversation, with the current skills, agent files and project context. A safe break is the end of a turn that ran tools. A run that finishes first isn't restarted. A long test run delays the refresh until it ends.

pstack says: `Refreshing <n> subagents at their next safe break.` If the agent image is out of date, it adds: `Extension and Pi changes apply after you restart Pi.`

Only skills, agent files and project context refresh. A new Pi version or extension needs a full restart of Pi. A run that the isolation policy now refuses is not refreshed. In a container, edited skills in `~/.pi/agent/skills` and `~/.agents/skills` reach runs through the read-only mounts. Package skills come from the image.

### herdr

If you run Pi in herdr, its pane shows as blocked while pstack waits on you. That is while a Pi question box is open, and while the epic waits for `/approve`, a stuck story waits for `/story`, or a cut-off role waits for your choice (`/resume-agents`). The pane's label says which. pstack only emits `herdr:blocked` events on Pi's event bus, and herdr's Pi integration decides what to show. Only the window that drives the epic holds its label, and subagents hold none. pstack never runs herdr or touches its socket.

### Several Pi windows

Only one Pi window drives an epic. Other windows show it read-only, as `epic <name> is driven by another Pi window`, and refuse epic commands. A window takes over an epic when its owner's heartbeat is more than 120 s old or its process has exited. For 45 s after a window wakes from sleep, a stale owner whose process is still running is not taken over.

## Deep research

```text
/skill:deep-research <question>
```

pstack researches the question on the web and saves one report, with a link for every claim.

1. The main session may ask you one round of questions. Then it splits the question into 2 to 5 topics, or 1 for a narrow question, shows them and goes on.
2. One `researcher` subagent per topic searches, opens the pages it relies on, and returns notes with links. If a gap would leave the question unanswered, up to 2 more researchers start, once.
3. One `report-writer` subagent writes the report from the notes. It has no web tools, so it adds no source of its own.
4. You get a short summary and the file's path.

Neither kind of subagent has a shell, or an edit or write tool. Repositories and PDFs that a researcher fetches are kept in the system's temp folder. Both run on the main session's model unless your model rule has a `deep-research researcher` or `deep-research writer` line (`/skill:setup-pstack` writes them).

**Where reports go.** Each report is `<main checkout>/.pi/pstack/research/<date>-<title>.md`, or under the session's folder when you are not in a git repository. A report never replaces another. Git ignores the folder, so copy a report elsewhere if you want to commit it.

**Follow-ups.** Ask more in the same conversation. The researcher that read the sources answers, for about a week. After a restart of Pi, reopen the conversation with `/resume` first. Ask for an updated report and it is saved as a new file. After that week, or outside a git repository, where pstack saves no subagent conversations, a new researcher starts from the saved report instead.

**What leaves your machine.** Search terms go to Exa, and the sites that researchers open see a normal visit. Researchers are told to put no code, internal names or secrets in a search. That is an instruction, not a guarantee, so check your company's rules before you use this for work. A web page could also try to trick a researcher into putting something it can read into a web address. Its reads are limited to the checkout, saved research, fetched pages and pstack's own files, so do not run it in a checkout with secrets in it.

**Setup.** The web tools come from `pi-web-access`, which the setup script installs. If you installed only pstack, run `pi install npm:pi-web-access@0.48.0` and restart Pi. pstack never installs it for you.

**Search providers.** `~/.pi/agent/web-search.json` says which providers may be used; with `PI_CODING_AGENT_DIR` set it is in that folder instead, and with only `XDG_CONFIG_HOME` set it is in `$XDG_CONFIG_HOME/pi`. The setup script writes one that allows only Exa, unless you have one:

```json
{"webSearch": {"allowedProviders": ["exa"]}}
```

To use others, add them to the list (see [pi-web-access](https://www.npmjs.com/package/pi-web-access)). Without this setting, a failed Exa search can go to another provider and use a paid key you have in Pi, such as OpenAI's. The setting limits search only: opening a YouTube link can use a Gemini or Perplexity key if you have one set.

## Working notes

A long session is cut from time to time: pi-tuck, or Pi itself, replaces the old conversation with a summary. What a summary loses first is why something was decided. So the agent keeps short notes with the `notes` tool: the goal, each decision with its reason, and the questions still open. After every cut, pstack puts them back right before the summary. This works in the main session and in subagents, whoever makes the cut.

- `/notes` shows you the notes. To change one, tell the agent.
- The notes belong to the session. They come back with `/resume` and follow its branches, and a new session starts without any.
- They hold at most 8,000 characters. At the limit, the agent has to drop what no longer matters.
- If a session is cut before any notes exist, pstack asks the agent to write them from the summary.
- The `researcher` and `report-writer` helpers have no `notes` tool.

Notes are for one session. Two skills help with what should outlive it:

| Skill | What it does |
| --- | --- |
| `/skill:grilling` | Interviews you about a plan before anything is built. It asks every question that can be answered now in one round, each with a recommended answer, until nothing is left open. |
| `/skill:domain-modeling` | Settles what the project's words mean, in `GLOSSARY.md`, and records the few decisions worth it in `docs/adr/`. |

The agent may also start either one itself when a request fits. When the root of the checkout has a `GLOSSARY.md`, a `GLOSSARY-MAP.md` or a `docs/adr` folder, pstack tells every session and subagent to use it.

## Loops, limits and long reports

- **Loops.** When an agent makes the same tool call with the same arguments 3, 5 or 8 times in a row, pstack adds a reminder to the result. It never blocks the call. Calls that Pi itself turns down, such as one with a missing argument, are not counted.
- **Limits.** pstack stops a subagent at 300 turns or $10, whichever comes first. It waits for the turn to end, so a run can go over by about a turn. The subagent shows as failed, with the limit it reached. In a git repository its conversation is saved, so a [follow-up](#follow-ups) can let it go on, with the full limits again. An epic role stopped this way counts as a run without a result, unless it had already submitted one.
- **Long reports.** The agent that started a subagent sees the first 48 KB of its report, and the path of a file with all of it. The main session's files are in `.pi/pstack/reports/`. pstack never deletes them, so clear the folder when you like. Opening a report on the Agents tab shows all of it.

Change the limits with `subagentLimits` in `workflow.json`. `0` means no limit:

```json
{ "version": 2, "subagentLimits": { "turns": 150, "cost": 3 } }
```

A change applies to the next subagent that starts. A subagent's own helpers are counted separately, each with the same limits. For a model without prices in Pi, only the turn limit works.

## Workflow file

`workflow.json` says which steps an epic runs, in what order, and who does each one. The package's [`workflow.json`](workflow.json) is the default, and it runs the flow described in [The orchestrator](#the-orchestrator).

The file has `"version": 2` and two step lists. `project` steps run once per epic. `story` steps run for each story, in waves. The other settings (`maxParallelStories`, `autoMode`, `testCommand`, `sandboxes`, `lessonsPerBrief`, [`subagentLimits`](#loops-limits-and-long-reports), `orchestratorAllowTools`, `rubberDuck`) sit at the top level.

Each step has:

| Field | Meaning |
| --- | --- |
| `id` | Unique name, in lowercase letters, digits and dashes. Shown on the dashboard and stored in the epic. |
| `kind` | One of the kinds below. It decides what the step's result looks like and what pstack does around it. |
| `agent` | The role that does the step, by role file name. A story review step can name a list of roles, each once, and then every one must pass. Project steps name one role. Approval, check and pr steps have no agent. |
| `onFail` | For review, check and proof steps: the earlier step a failure sends the work back to. For write steps (optional, default the step itself): where a failed test run or uncommitted work after this step goes. |
| `rounds` | The loop limit, default 3. Past it, the story is stuck. Only for a step some failure counts against (see "Round counters" below); on any other step it is refused. |
| `afterFix` | For review, check and proof steps. `"walk"` (default): after a fix, the story walks forward through every step again. `"return"`: once the fix's test run passes, the story goes straight back to the step that failed. |
| `tested` | For write steps: pstack runs the tests after the step, and a failure goes to the step's `onFail`. |
| `purpose` | For write steps: `"tests"`, `"code"` (default) or `"cleanup"`. A tests writer reports the test command, which the story uses when `testCommand` is `"detect"`. A code writer may send the work back once (see `sendBackTo`). A cleanup writer reports a summary and must come after the proof. |
| `rerunTests` | For review steps: how a blocker is proven. With `true`, each blocker names a test command, and pstack reruns that command: the blocker stands only if the output contains the excerpt the reviewer quoted or, with no excerpt, the command fails. Without it, each blocker names a file location and the change to make. A blocker that isn't proven is kept as a note. pstack tells the reviewer which rule applies. |
| `sizes` | The epic sizes the step runs for: `tiny`, `small`, `epic`. Default: all. |
| `when` | `"risky"`: the step runs only for stories marked risky. |
| `command` | For check steps: the command to run. |
| `sendBackTo` | For code writers: an earlier review step whose author this writer may send the work back to once, saying its input is wrong. It counts as a failure of that review. |

**Round counters.** Each failure uses one round of one step's `rounds`. A failure at a step with `afterFix: "return"` uses that step's own rounds. Any other failure uses the rounds of the step the work goes back to. In the default file, code review, failed test runs and Deslop failures all count against `code`, while proof, thermo and interrogate each count on their own.

### Step kinds

Project steps run in order before the stories, except a `curate` step, which runs after every story has settled.

| Kind | List | What it is | Result |
| --- | --- | --- | --- |
| `spec` | project | An agent writes the spec. | A summary |
| `review` | both | An agent passes the work on or sends it back to `onFail`. A story review step can name several agents, a panel; a project review step names one. | A verdict |
| `split` | project | An agent splits the epic into stories and waves. | Stories |
| `approval` | project | Waits for your OK, unless auto mode is on. | None |
| `issues` | project | An agent drafts GitHub issues; the extension creates them and links the sub-issues. | Issues |
| `curate` | project | An agent proposes lesson and role edits at the end. It must be the last project step. | Edits |
| `plan` | story | An agent plans the story, including how it will be proven. | A plan |
| `write` | story | An agent changes code and commits. Uncommitted work is refused. | Optional send-back |
| `check` | story | pstack runs `command` in the story's worktree, with the test runs' timeout. Exit 0 passes. Otherwise the output goes to `onFail` as the failure. The command must not write tracked or untracked files: a check that leaves the worktree dirty fails, even with exit 0. No agent. | Exit code and output |
| `proof` | story | An agent proves the change runs, using the plan's method. | A proof |
| `pr` | story | pstack pushes the branch and opens the PR. | None |

A workflow has at most one `split`, one `issues` and one `curate` step. No kind merges a PR. A workflow with no `split` step runs tiny and small changes only.

### Example: a small workflow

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

A story plans, codes, passes `npm run lint` and one review, proves the change runs, and opens its PR. The plan and proof steps are there because the safety rules require them. `planner`, `coder` and `reviewer` need role files. With no `split` step, this workflow runs tiny and small changes only.

### Safety rules

pstack checks these rules when it loads the file. A file that breaks one is refused: the error names the file, the step and the rule, and no epic starts until it is fixed. No setting turns a rule off.

1. **No merging.** No kind merges. The merge guard, the credential-free environment and the push rules don't read this file.
2. **Proof before the PR.** For `small` and `epic`, the story list has a `plan` step and then a `proof` step, both before `pr`. `tiny` has no plan and no proof.
3. **Proof before cleanup.** Every cleanup write step comes after a proof step that runs, for every size and for risky stories and the rest. A cleanup step can't run for `tiny`, which has no proof.
4. **No harness without proof.** The [runtime proof](#the-orchestrator) rules live in the plan and proof kinds, and the file can't change them.
5. **Approval before code.** The project list has exactly one `approval` step, and it runs for `small` and `epic`. The `split` step comes before it, and the `issues` step after it. A project step after it can't send work back (`onFail`) to a step before it. For `small` and `epic`, the first story step that runs is a `plan` step. For `epic`, no story step runs before approval. For `small`, the plan step and the review steps right after it that send work back to it run first, because the approval report is the story's plan, and the step after them can't be a `check`, which pstack would run before approval.
6. **Credentials only for the issues kind.** No other step gets your GitHub login, whatever role it names.
7. **Decisions go through the rubber duck.** This is not a step, and the file can't change it.
8. **The file is never an agent's to change.** A Curator edit names a role and writes only that role's file, so an edit aimed at a workflow file is refused as an unknown role.

pstack also checks that:

- every `onFail` names an earlier `write`, `plan` or `spec` step in the same list (a write step may name itself), and that step runs wherever this one runs: for every size, and for risky stories and the rest;
- every `sendBackTo` names an earlier review step;
- `pr` is the last story step, appears exactly once, and has no `sizes`;
- every size runs at least one story step besides `pr`;
- the first story step for a size is not a `check`: a new story has no worktree until a role runs;
- `when` is not set on project, plan or pr steps;
- `rounds` is at least 1, `sizes` is not empty, no agent name is empty, and no list names an agent twice;
- each field appears only on the kinds the table above names.

When an epic starts, pstack also checks that every agent the workflow names has a role file, and refuses to start the epic if one doesn't.

### Layers and running epics

- **Files layer.** The package default comes first, then `~/.pi/agent/pstack/workflow.json`, then the repo's `.pi/pstack/workflow.json`, each over the one before. Settings merge field by field. The `project` and `story` lists replace whole: a file that has one replaces that list, and a file without it keeps the list below it. So a repo can turn on `autoMode` and keep the machine's steps. The rules run on the merged result, and an error names every file used, most specific first.
- **An epic keeps the steps it started with.** It stores a copy of the workflow, so editing the file mid-epic changes only new epics. While an epic is active, the orchestrator is shown that epic's copy. A file that breaks a step rule mid-epic doesn't stop the active epic: it runs its stored steps and takes the other settings from the file, and no new epic starts until the file is fixed. A file that isn't valid JSON or doesn't fit the schema pauses the active epic: pstack spawns no role until the file loads.
- **The old format is refused.** A file with `roles`, `maxRounds` or the `trackIssues`, `interrogateRisky` and `curator` switches won't load. Move each into the steps: a role becomes a step's `agent`, a round limit its `rounds`, and a switch whether the step is in the list. `interrogateRisky` is the `interrogate` review step with `"when": "risky"`.

## Agent isolation

pstack can run agent work in a container that holds no GitHub, git or SSH credentials. It does hold one secret: the model provider key for the run (an Anthropic or OpenAI key from Pi's `auth.json`), which is passed in so the agent can call its model. Isolation stays off until a container engine answers. pstack installs no engine: it uses Docker or Podman if one is already running, found from the commands your harness files and role files mention, then from your PATH. It starts, installs and repairs nothing.

**What runs in the container.** Every subagent and role run, each story's worktree and its test and check commands, the epic folder's spec, plans and proof, and, with orchestrator mode on, the main session's `bash`, `grep`, `find`, `ls` and `read`. There is one container per Pi session, running as a non-root user with every capability dropped, a read-only root file system, and the default bridge network. Your own skill folders, `~/.pi/agent/skills` and `~/.agents/skills`, are mounted read-only too, each only when it exists, so a `/reload` picks up edited skills; a link in them that points outside the folder does not resolve in the container, and package skills come from the image and change after a restart. Your checkout is mounted read-only at `/src`, and a session in a linked worktree gets that worktree read-only at `/session` too. Work goes in a Docker or Podman volume, `pstack-repo-<hash>`, and a shared `pstack-cache` volume holds the npm, pip and Bun caches. No engine socket is mounted. The container gets no `GH_TOKEN`, no ssh agent, no git config and no `gh` login, and its git runs with no prompt, no ssh, no credential helper and no askpass program. Besides those git settings, the only environment it gets is `PSTACK_*` names and the model provider key for the run, read from Pi's `auth.json` (`api_key` entries only; an OAuth login gives no key, so such a run stops at start and names the provider).

**How work comes back.** pstack pushes, opens PRs and writes issues itself, on the host, as before. A story's branch comes out of the container as a git bundle, which pstack fetches into your repo with object checks, never by force. If your copy of a `pstack/` branch has commits the container's lacks, pstack keeps yours, puts the container's at `refs/pstack/diverged/<branch>` and says so. A subagent that edits your checkout in place (an own-session subagent) works on a copy in the container. Its edits come back as a patch that pstack builds on the host from git trees, never from text the agent wrote, and applies to your checkout. Some paths are refused, because they could run a command with your credentials: links, submodules, git and hook folders, editor and coding-agent settings, the context files coding agents load (`AGENTS.md`, `CLAUDE.md` and the like), and Pi and pstack settings. The list is `DENIED_PATHS` in `extensions/pstack/container.ts`. A refused result is kept, and nothing from it is applied.

**Status.** The dashboard and `/isolation` show one of these:

- `isolated: docker` or `isolated: podman`, with ` (outside: <tool names>)` added when `orchestratorAllowTools` lists tools that still run on the host;
- `not isolated: no container engine answered`;
- `not isolated: probe found <what>`.

Isolation is claimed only after a probe runs inside the container as an agent would and finds no way to a GitHub credential: a token in the environment, a `gh` login, a git credential, your credential files through any mount, an agent or D-Bus socket, a container engine's API (a socket, or TCP on ports 2375 and 2376), a canary file pstack writes to your home, a credential or a configured credential helper in the checkout's git config (including a linked worktree's own config), or a GitHub token in the checkout's untracked or ignored files. If the probe finds anything, or no engine answers, pstack runs agents as it did before, on the host, with the protections in [Merging stays with you](#merging-stays-with-you). `/isolation` checks again and also prints which engine was chosen and which file named it. To override the choice, set `"engine"` in `~/.pi/agent/pstack/isolation.json`.

**Settings** (in `workflow.json`):

- `requireIsolation` (default `false`). When `true`, pstack starts no agent unless the container is up and the probe passed, instead of falling back to the host.
- `isolation.image`. A base image for the agent image, such as one with your project's toolchain. pstack builds its own layer on top of it. It must be Debian or Ubuntu based, with `apt-get`; Alpine is refused.

pstack builds the image from the pinned Pi, pstack itself, and the `npm:` packages in your `~/.pi/agent/settings.json`. Packages from other sources are left out, and `/isolation` lists them.

An epic keeps the mode it started in. If the engine stops mid-epic (Docker Desktop quits, say), a container epic pauses with a message and never moves to the host, because its code is in the volume. A plain epic stays plain when an engine appears, and the dashboard shows it as `plain epic (agents on the host)`. Runtime proofs that need a container engine (`docker run`, `podman compose up`) cannot run in the container, so a plan in a container epic records them as `none`, and you accept or reject the story.

pstack's own git and gh calls, the ones that do hold your credentials, run with hooks off, and its push uses `--no-verify`.

### What stays open

The container does not close these:

- **GitHub Actions.** A workflow in code pstack pushes can run with the repository's Actions token. In each repository's **Settings → Actions → General**, set the default workflow token to read-only, and turn off **Allow GitHub Actions to create and approve pull requests**. The [ruleset](#guarantee-github-ruleset) covers the rest.
- **Code you run yourself.** Agent-written code is data until you run it. `npm test` on a fetched branch, run on the host by you, has your credentials.
- **The main session with orchestrator mode off.** `/orchestrator off` gives you normal Pi on the host with your credentials, because you drive it.
- **Ignored secret files in the checkout.** The checkout is mounted read-only into the container, and an agent can read any file in it, ignored ones included (a `.env`, say). The probe flags a GitHub token or credential it finds there, and `isolated` is not claimed while it does. Other secrets are yours to keep out of the checkout.

The real-engine test, `test/container.integration.test.ts`, runs only where an engine answers, and is skipped otherwise. `.github/workflows/integration.yml` runs it on Ubuntu for each pull request, where Docker is installed.

## Cheap test runs

`PSTACK_SUBAGENT_MODEL` pins every subagent to one model, whatever the parent asks for. To try the whole flow for a few cents:

```powershell
$env:PSTACK_SUBAGENT_MODEL = 'anthropic/claude-haiku-4-5:off'
pi --model anthropic/claude-haiku-4-5 --thinking off
```

## More

- [docs/harness/pi.md](docs/harness/pi.md): how pstack's Cursor and Claude Code tools map to Pi.
- [docs/guide](docs/guide/README.md): the pstack guide.
- [docs/PSTACK-README.md](docs/PSTACK-README.md): the original pstack README.

## Credit and license

pstack is by Lauren Tan ([poteto](https://x.com/poteto)) and is MIT licensed. This port keeps that license (see [LICENSE](LICENSE)). The Pi extension in `extensions/pstack` and the setup scripts are additions made for this port.

`skills/deslop` and `skills/thermo-nuclear-code-quality-review` are copied from Cursor's [cursor-team-kit](https://github.com/cursor/plugins/tree/main/cursor-team-kit) (MIT, Copyright (c) Cursor). `skills/domain-modeling` and `skills/grilling` are copied from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, Copyright (c) 2026 Matt Pocock). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
