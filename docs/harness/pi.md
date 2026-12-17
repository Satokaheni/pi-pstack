# pstack in Pi

pstack skills use Cursor names. In Pi, read this file once per session, then map each Cursor name in a skill with the tables below. `<pstack>` means the folder that holds `skills/`, `agents/` and `docs/`. The pstack extension names its absolute path in your system prompt. If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

The pstack extension adds the tools this file names: `task`, `task_control`, `ask_user`, `todo` and `notes`. It also adds `epic` and `save_report` in the main session only, `report_step` in subagents, and `submit_result` in role subagents only. Pi has no other subagent, question or todo tool.

## Tools

| Cursor | Pi |
| --- | --- |
| `Task` | `task`. See Subagent fields. |
| `AskQuestion` | `ask_user`. In the main session each question needs a `recommendation`, and the call needs `duck_run`: the id of a finished `task` with `role` `rubber-duck` on the decision, started after your previous `ask_user`. In print mode (`pi -p`) it has no UI and hands the questions back with the duck's second opinion. Then ask in plain text. |
| Open a todolist | `todo`. Send the whole list each time with one item `in_progress`. The user sees it under the pstack dashboard. |
| None: what must outlive a cut of the conversation | `notes`: the goal, decisions with their reason, and open questions. Each call adds to the earlier notes, and `drop` removes some by id. After a cut, pstack puts them back before the summary. |
| Run another pstack skill (`/name` or "the **name** skill") | `read` `<pstack>/skills/<name>/SKILL.md` and follow it. When you tell the user to type it, write `/skill:<name>`. |
| `Grep`, `Glob` | `grep` and `find` when the session has them. Otherwise `bash` with `rg`. |
| `ReadFile`, `StrReplace`, `Write`, `Shell` | `read`, `edit`, `write`, `bash`. |

## Subagent fields

Each `task` call starts a separate `pi` process with its own context window. It loads the same packages, so it has the pstack skills and this file.

| Cursor | Pi `task` |
| --- | --- |
| `description` | `description`. Keep it 3 to 5 words. It is the row label on the dashboard. |
| `prompt` | `prompt`. The subagent sees nothing else, so list file paths, and paste upstream reports or name their subagents in `notesFrom`. |
| Upstream reports pasted into `prompt` | `notesFrom: ["a1", "a2"]`, the ids of finished subagents of this conversation. pstack adds each one's latest report to the end of `prompt`, whole. It works with `followUp` too, but not with `role`. A report from before a restart of Pi is no longer in memory, so it is refused. |
| `subagent_type: generalPurpose` | Omit, or `subagent_type: "generalPurpose"`. |
| `poteto-agent`, `comment-sicko` | `subagent_type: "poteto-agent"`, `subagent_type: "comment-sicko"`. The persona comes from `<pstack>/agents/`. |
| None: one topic of web research | `subagent_type: "researcher"`, for the deep-research skill. It reads files and the web, and returns notes with links. It has no shell and no edit or write tool, starts no subagents, and takes no worktree. Its file tools open only the checkout, saved research, the pages it fetched and pstack's own files; fetched repositories and PDFs are kept in the temp folder. It needs the web tools of `pi-web-access`: without them the call is refused with the install command. |
| None: a cited report from researchers' notes | `subagent_type: "report-writer"`, for the deep-research skill, with the researchers in `notesFrom`. It reads files, and has no shell, no edit or write tool and no web tools. Save its report with `save_report`: `run` is its id, and `title` names the file. |
| `readonly: true` | `readonly: true`. It removes `edit` and `write` but keeps `bash`, so the brief also says "do not edit files", and you check `git status` afterward. |
| `readonly: false` | Omit. |
| `environment: "cloud"` | `worktree: true`. The extension makes a git worktree beside the repository on a new `pstack/<label>-<id>` branch and runs the subagent there. The result names the path and branch. |
| `environment: "local"` | Omit. |
| `cloud_base_branch: <b>` | `base_branch: "<b>"` with `worktree: true`. |
| `run_in_background: true` | Omit. Background is the default. The report arrives as a message when the subagent finishes, and it starts a turn if you are idle. Never poll with `task_control`. |
| `run_in_background: false` | `run_in_background: false`. The call waits for the report. Subagents always run their own `task` calls this way. |
| `resume`, a message to an agent | A finished subagent this conversation started takes a follow-up: `task` with `followUp: "<id>"` and the message as `prompt`. It continues its own conversation, and its answer arrives as a message. A running subagent can't take a message: spawn a new `task` and paste the earlier report into its brief. To stop one, use `task_control` with `action: "stop"`. |
| `file_attachments` | List the paths in the brief. |

Pi's `/resume` and `pi --continue` bring back the main session. For subagents, see "Resume and refresh" in the README: saved conversations, the restart offer, `/resume-agents` and `/refresh`.

While orchestrator mode is on, a `task` without `role` runs read-only. The `role` and `story` fields are in Orchestrator.

### Progress on the dashboard

The user watches a dashboard. By default it is a Chat / Agents tab bar on the top line of the screen: `alt+a` or `/agents` opens the Agents tab, a full screen with each subagent's step, model, elapsed time, cost, branch and report headline. There the user can open a report (enter), stop a subagent (`s`) or clear finished ones (`c`); `esc` or `alt+a` goes back to Chat. `/dashboard side` shows it instead as a panel at the top right (rows above the input under 110 columns), and `/dashboard above` as rows above the input; `/dashboard` with no argument cycles through them and `PSTACK_DASHBOARD=tabs|side|above` sets the default. A subagent shows **PR ready** once that subagent opens a pull request and finishes; its PR link is a clickable OSC 8 link, and the dashboard polls the PR with `gh pr view` each minute to show **PR closed** or **PR merged** instead. Subagents feed it with `report_step`.

- **When you write a brief** for a playbook step, name the playbook and its numbered steps, so the subagent can report "step 3 of 6".
- **When you are a subagent** (your system prompt says so), call `report_step` as you start each step of the playbook or plan you follow, with `step`, `index`, `total` and `playbook`. Call it with `pr_url` as soon as `gh pr create` prints the URL. The extension also catches the URL from `gh pr create` output and from your final report.

## Models

| Cursor | Pi `task` `model` |
| --- | --- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | Pass it as is. The extension maps it to `--model claude-opus-5-5 --thinking xhigh` and drops `-fast`. |
| A role value `<model> <effort>`, such as `opus high` | Pass it as is. A family name resolves to the newest available model of that family. |
| A `grok-*`, `gpt-*`, or other slug that `pi --list-models` does not show | Pass it as is. The extension runs the subagent on the parent model and the result says so. Repeat that note to the user. |
| `auto` or `inherit-parent` | Omit `model`, or pass it as is. Both run on the parent model and thinking level. |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `~/.pi/agent/pstack-models.md`. If it is missing, the extension reads `~/.claude/rules/pstack-models.md`. It puts the rule's role lines in your system prompt. If neither file exists, use the skill's default slug. |

When the environment variable `PSTACK_SUBAGENT_MODEL` is set, such as `anthropic/claude-haiku-4-5:off`, every subagent runs on that model whatever `model` says. Use it to cap cost while testing.

Pi thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`, clamped to what the model supports.

## Orchestrator

The main session is an orchestrator by default. It never edits code: the extension removes `edit` and `write` and blocks `bash` commands that write files. For any request that changes code, read `<pstack>/skills/orchestrate/SKILL.md` and follow it. Subagents are never in orchestrator mode.

No agent merges a pull request or deletes a remote branch. Subagents, and this session's shells while orchestrator mode is on, run without GitHub credentials; the extension pushes story branches and opens PRs itself. In every session pstack also refuses the commands it recognizes as a merge or a remote branch deletion, commands that name or reset the credential environment variables, and tools whose names say they merge or delete a branch. No agent runs `git push`: the extension pushes story branches. With orchestrator mode off, the user's own session may push, checked in the repository git runs in: not through a push mapping in git config, not to the base branch (`origin/HEAD`, or the usual names), and not when pstack cannot tell which repository that is. This guard is best effort, so do not look for a way around it: a refused command is the answer. The issue writer has no credentials either: it submits the issue drafts, and the extension creates the issues and links the sub-issues.

### Guarantee: GitHub ruleset

The local guard stops accidental and naive merges. It does not stop a deliberately evasive agent, because agents run as the user. The guarantee is a GitHub ruleset the user adds, and it has limits:
- Any token with admin rights on the repository can merge through a bypass, or edit and delete the ruleset. The `gh` and Git Credential Manager logins normally have those rights.
- A ruleset on the default branch covers only the default branch.
- Rulesets on private repositories need a paid plan.

The strongest setup without OS isolation, which the README spells out:
- a fine-grained token replaces the `gh` and Git Credential Manager logins on the machine (Contents, Pull requests and Issues read and write, Metadata read, no Administration, no Workflows);
- an empty bypass list;
- a second collaborator account that approves in the browser, whose credentials never touch the machine;
- "Allow GitHub Actions to create and approve pull requests" kept off.

Two points are unverified: whether a role bypass still applies to a non-admin fine-grained token, and whether a `~ALL` deletion rule blocks the automatic deletion of head branches. OS isolation is the fully local fix, and it is designed separately.

Agents must not merge, bypass a rule, or create, edit or delete a ruleset, and GitHub records every merge and ruleset change. Setting up the ruleset is the user's job: never run the README's `gh api` call.

| Tool | Pi |
| --- | --- |
| `epic` | Main session only. Actions: `start` with `name` and `size` (`tiny`, `small` or `epic`), refused while another epic is active in the repository; `status`; `flag_risky` with `story` and `risky`. State lives in `<main checkout>/.pi/pstack/epics/<slug>/state.json`, so a restarted session picks it up. |
| `task` `role` | A role name from `agents/`, such as `code-writer`. The role file sets the model, thinking, read-only flag and instructions. The call rejects `model`, `readonly` and `subagent_type` with it. The extension refuses a spawn that is out of order, over the round limit, or before approval, and a role whose model Pi cannot run fails with the role and the model named. |
| `task` `story` | The story id for a per-story stage. The subagent runs in that story's worktree. Leave it out for epic-level stages: spec, spec review, split, issues, curator. |
| `submit_result` | Only in role subagents. The role ends its run by calling it once. Its fields depend on the stage: a review gives `verdict` and `findings`, the Implementation Planner gives its plan and proof method, the Test Writer gives the test command. The result travels back with the subagent's report. |

| Command | Pi |
| --- | --- |
| `/approve` | Approves the reported plan. Only the user can approve. |
| `/auto on\|off` | Auto mode for this session: skips the plan approval and the Curator's confirmation, nothing else. A Curator edit that changes a role's settings still waits for the user. The tab bar shows `AUTO`. |
| `/orchestrator on\|off` | Orchestrator mode for this session. On keeps only `read`, `grep`, `find`, `ls`, `bash` (writes blocked), `task`, `task_control`, `epic`, `todo`, `notes`, `ask_user`, `save_report` and the tools in `workflow.json` `orchestratorAllowTools`; a `task` without `role` is a read-only helper under the same limits. Off restores the other tools. The tab bar shows `ORCH` while it is on. |
| `/story <id> pass\|retry [n]\|drop` | Resolves a stuck story: continue as if the loop passed, grant n more rounds (default 1), or drop it and block its dependents. `/story spec retry [n]\|pass` does the same for the spec loop. `retry` on a story at `pr` whose PR failed to open tries the PR again. |
| `/replan spec\|split` | Sends an epic's plan, while it awaits approval, back to the spec or the story split. Its stories are cleared. |

Roles are looked up in `<repo>/.pi/pstack/`, then `~/.pi/agent/pstack/`, then `<pstack>`. The first found wins. The `workflow.json` files in those places layer instead: see the README's [Workflow file](../../README.md#workflow-file) section.

## setup-pstack

The pstack extension reads `~/.pi/agent/pstack-models.md` into every new session. Follow `setup-pstack` with these changes:

- Detect. Run `pi --list-models`. The detected models are its `model` column. Write a model as `<family-or-id> <effort>`, such as `opus xhigh` or `claude-sonnet-5-5 high`. The effort is the last token, so the budget step works as written.
- Defaults. Map each default slug with the rows above. `claude-opus-5-5-xhigh` is `opus xhigh`. A `grok-*` default with no detected model is `inherit-parent`.
- Questions. Use `ask_user`.
- Write. Write `~/.pi/agent/pstack-models.md` with no frontmatter, then the comment lines, the `# budget` line, and one line per role from step 5. Overwrite the whole file. Never put the role lines in `AGENTS.md`.

## Paths

| Cursor | Pi |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.agents/skills/` or `.pi/skills/`, and `~/.pi/agent/skills/` or `~/.agents/skills/`. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | `<pstack>`, `<pstack>/package.json`. The poteto-mode path is in your system prompt, so a `poteto-agent` never searches for it. |
| `.cursor/rules/*.mdc`, always-applied rules | `AGENTS.md`, or `CLAUDE.md` when no `AGENTS.md` exists, in the project or `~/.pi/agent/`. Pi never reads `.mdc` files. The model rule is the exception. See Models. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. The package ships the skills, `agents/`, `docs/guide/` and the pstack README as `docs/PSTACK-README.md`. Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `~/.pi/agent/sessions/`, grouped by working directory. Each session is a `.jsonl` file. The newest file in this workspace's folder is the current session. Subagents run with `--no-session` and leave no transcript; their report is the message you received. |
| `/loop` | Pi has no `/loop`. Keep the hunt in your own turn, or delegate it to a `task` with a stop condition in the brief. |

## Cursor-only features

Pi has no Cursor Automations, Bugbot, Cursor cloud agents, or built-in PR tool. When a step needs one, put one line in your reply, `Skipped in Pi: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| Cursor | Pi |
| --- | --- |
| Cursor Automations: routines, `update_state` routine calls, `api2.cursor.sh/automations` webhooks, routine wakes, and `SendToUser` secret requests | Skip with the line. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with the forge command that the step gives. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to a worktree, as in Subagent fields. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line. |
| PR and CI event subscriptions | Pi has none. A subagent that owns a PR checks `gh pr checks` itself before it reports. |
