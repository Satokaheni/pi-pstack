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
| pi-pstack (this repo) | 58 pstack skills plus `orchestrate`, `deslop` and `thermo-nuclear-code-quality-review`, the orchestrator and its default roles, the `task` subagent tool, `todo`, `ask_user`, and the Chat / Agents dashboard. |
| [pi-tuck](https://www.npmjs.com/package/pi-tuck) 1.18.1 | Compacts long sessions without calling a model. |
| [pi-codegraph](https://www.npmjs.com/package/@henryqw/pi-codegraph) 0.10.0, with the CodeGraph CLI 1.6.7 | A code graph for each worktree, so agents find code without grepping. It asks before it indexes a repo. |
| [agentmemory](https://www.npmjs.com/package/@agentmemory/agentmemory) 0.9.35 | Local memory across sessions. Runs on localhost and needs no API key. |

After the script finishes:

1. Start the agentmemory daemon. It doesn't start on boot: `npx -y @agentmemory/agentmemory@0.9.35`
2. Add a model provider: `pi auth login anthropic --api-key`
3. Open a new terminal and run `pi`.

To get only the pstack package: `pi install git:github.com/Satokaheni/pi-pstack`

After you update pstack, restart Pi. `/reload` keeps the running session's pstack code, so a fix (a safety fix included) applies only after a restart.

## The dashboard

When a subagent starts, a tab bar appears on the top line of Pi:

```
 Chat   Agents  2 running · 1 PR ready · $0.08                       alt+a switch
```

Press `alt+a` or run `/agents` to open the **Agents** tab. It shows each subagent's playbook step, progress bar, model, elapsed time, cost, branch and report headline. A subagent shows **PR ready** with its link once it opens a pull request and finishes. pstack checks the PR with `gh` every minute, so it switches to **PR closed** or **PR merged** when that happens on GitHub. The link is clickable: click it in Pi's default fullscreen mode, or ctrl+click it in regular mode.

| Key | Agents tab |
| --- | --- |
| `↑` `↓` | Select a subagent |
| `enter` | Open its full report |
| `s` | Stop it |
| `c` | Clear finished subagents |
| `esc` or `alt+a` | Back to Chat |

`/dashboard tabs|side|above` changes the layout. `side` is a panel at the top right, and `above` is rows above the input. `PSTACK_DASHBOARD` sets the default layout.

## The orchestrator

By default the main Pi agent is an orchestrator. When you ask for a code change, it sizes the work, plans it with role subagents, splits an epic into stories, orders them in waves, and runs each story through review loops. Each role runs on the model its role file names, so cheap models write the code and a model from another family reviews it. The orchestrator never edits code itself, and nothing in pstack ever merges a pull request. You merge. See [Merging stays with you](#merging-stays-with-you) for how pstack keeps agents from merging and what it cannot promise.

The flow:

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
| `/orchestrator on\|off` | Orchestrator mode is on by default: the main session keeps only read-only tools, `bash` without writes, and its own tools (`task`, `epic`, `todo`, `ask_user`), plus any you list in `orchestratorAllowTools`. Off gives you normal Pi for this session. The tab bar shows `ORCH` while it is on. While it is on, this session's `bash` and `powershell` run without your GitHub credentials. In every mode and session, pstack refuses the commands it recognizes as merging a PR or deleting a remote branch (best effort; see below). |
| `/story <id> pass\|retry [n]\|drop` | Resolves a stuck story: accept it as it is, grant n more rounds (default 1), or drop it and block the stories that depend on it. |
| `/story spec retry [n]\|pass` | The same for a stuck spec loop. |
| `/replan spec\|split` | Sends an epic's plan, while it awaits approval, back to the spec or the story split. Its stories are cleared. |

**Rubber duck.** Before the orchestrator asks you anything, it talks the decision through with a read-only Rubber Duck from the other model family (`rubberDuck` in `workflow.json`: an Anthropic orchestrator gets `rubber-duck-openai`, an OpenAI one `rubber-duck-anthropic`). `ask_user` refuses a question without a recommendation and a finished duck run since the last question, and each question shows the recommendation and the duck's verdict, such as "Second opinion (gpt-6-sol): disagrees. It would pick: B.", so a dissent is never hidden. Commands you type need no duck.

A story that hits its round limit is stuck. pstack opens a draft PR with the work so far, and the orchestrator tells you the open findings and these commands.

**Runtime proof.** Each story's plan picks how to show that it runs: `local` (the project's existing way to run, as it is), `sandbox` (a target listed in `workflow.json`), or `none` with a reason. No agent builds a harness, such as a fake Slack server, unless the plan proves the existing run path and sandboxes cannot exercise the change and the reviewer accepts it. Unplanned harness code fails review.

### Merging stays with you

pstack guards against agents merging pull requests or deleting remote branches by accident, in two layers. Neither layer stops an agent that deliberately works around it, because agents run as you; the GitHub ruleset below is the stronger check.

1. **No credentials.** Every subagent, and the main session's `bash` and `powershell` while orchestrator mode is on, runs without your GitHub credentials: no `GH_TOKEN` or `GITHUB_TOKEN`, `gh` pointed at an empty config folder, git's credential helper cleared, and no ssh for git. pstack pushes story branches and opens PRs itself, with your credentials. The issue writer is the one role that keeps them, and its `bash` runs only `gh repo view`, `gh label list`, `gh issue create|view|list` and `gh api` reads of an issue or its sub-issue link.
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

What still remains: your own browser session on this machine, which a deliberate agent could reach. OS isolation, running agents as a separate user, is the fully local fix, and it is being designed separately.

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

Each role is a Markdown file in `agents/`. The frontmatter sets `model` (a full `provider/id`), `thinking`, `readonly`, `kind` and `skills`, and the body holds the instructions. `workflow.json` names the role for each stage and sets the round limits, `maxParallelStories`, the `autoMode` default, the test command, the allowed `sandboxes`, the `trackIssues`, `interrogateRisky` and `curator` switches, `orchestratorAllowTools` (extra tools, such as read-only MCP tools, the orchestrator may use), and `rubberDuck` (the duck role for each orchestrator provider).

pstack looks for each role, and for `workflow.json`, in three places. The first one found wins:

1. `<repo>/.pi/pstack/`
2. `~/.pi/agent/pstack/`
3. this package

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

`skills/deslop` and `skills/thermo-nuclear-code-quality-review` are copied from Cursor's [cursor-team-kit](https://github.com/cursor/plugins/tree/main/cursor-team-kit) (MIT, Copyright (c) Cursor). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
