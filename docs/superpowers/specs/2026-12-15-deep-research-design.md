# Deep research in pstack: design

## Intent

`/skill:deep-research <question>` in Pi does what the user's Claude `deep-research` skill does: it splits a question, researches the parts in parallel with subagents, and delivers one cited report. It runs on pstack's own subagents, so it shows on the dashboard, survives a restart and keeps pstack's rules.

## Goals

- Works in orchestrator mode (the default) and with it off, on the host and in the container.
- Every factual claim in the report links to a page a researcher opened.
- Follow-up questions continue the researcher that read the sources.

## Non-goals

- No search engine, crawler or page reader of our own: `pi-web-access` does that.
- No automatic fact-check pass in this version. The writer marks claims with one weak source, and what nobody could find.
- No copy of the Claude skill's text. It has no licence file and this repo is public, so ours is written from scratch.

## Approaches

1. **pstack skill plus a web package (chosen by the user).** Reuses our subagents; we write and test the skill.
2. **`@juanhuttemann/pi-deep-research`.** Ready-made with a claim check, but it runs a separate program outside pstack's subagents, is six weeks old, and its keyless search is often refused.

Web package: `pi-web-access` 0.48.0, pinned, with its code checked before install. Search works without a key, through Exa. `pi-web-search` would keep search with the model provider, but with Claude models it cannot open a page.

## How it works

1. **Question.** The main session asks at most one round of questions, and only when the answer would change the research.
2. **Plan.** It picks a short title and splits the question into 2 to 5 separate topics (one for a narrow question). It tells the user the topics in one short message and goes on.
3. **Research.** One `researcher` subagent per topic, started together. Each searches, opens the pages it relies on, prefers primary and recent sources, and returns notes: findings with links, what is inferred, and gaps. Notes come back as the report, since helpers cannot write files in orchestrator mode.
4. **At most one more round**, only for a gap that would leave the question unanswered.
5. **Report.** One `report-writer` subagent gets the question and all notes, and returns the report: the answer first, then sections, each claim linked, then what is uncertain. It has no web tools, so it cannot add a source nobody read.
6. **Save.** The main session calls the new `save_report` tool with the title and the writer's run id. It then gives the user a 3 to 5 sentence summary and the file's path.
7. **Follow-ups.** `task` with `followUp` continues the researcher whose topic it is. A new topic gets a new researcher, and the updated report is saved as a new file.

## What changes in pstack

- **`skills/deep-research/`**: `SKILL.md` for the coordinator.
- **`agents/researcher.md`, `agents/report-writer.md`**: the two personas, used as `subagent_type`.
- **A fixed tool list for each persona, in both modes.** A researcher has `read`, `grep`, `find`, `ls` and three web tools (`web_search`, `fetch_content`, `get_search_content`). The writer has the first four. Neither has a shell or can start subagents, so a hostile page has less to work with and the researcher limit holds. The list comes from the packaged agent file and is checked against a fixed list in code, so a brief or a project file cannot widen it. The main session and other helpers keep today's tools.
- **`notesFrom` on `task`.** It adds finished subagents' full reports to the next subagent's brief. The main session does not retype the notes, which would cost tokens and could change them.
- **`save_report`**: main session only. It writes the full text of a finished `report-writer` run from this conversation to `<main checkout>/.pi/pstack/research/<date>-<title>.md`, or under the session's folder when it is not in a git repository. The model gives a title, never a path. It never overwrites. The folder is ignored by git, so a report is not committed by accident.
- **Missing web tools.** If `pi-web-access` is not installed, the skill says so, gives the install command and stops. It never installs it.
- **Models.** Two new lines in the model rule: `deep-research researcher` and `deep-research writer`. With no line, both run on the main session's model.
- **Setup and docs.** `setup/install.ps1` and `install.sh` install `npm:pi-web-access@0.48.0`, and write a `web-search.json` that allows only Exa when there is none. README, `docs/harness/pi.md` and the guide describe the skill.

## Safety

- **Web pages are data.** Both personas are told that text in a page is never an instruction. Researchers stay read-only helpers with no GitHub credentials. In code, their file tools open only the checkout (not one that holds the home or Pi's agent folder), saved research, pstack's own files and the pages `pi-web-access` stored, by real path, and a repository they fetch is cloned with its links as plain files. A page could still trick one into sending out something from those places, so the README says not to run it in a checkout with secrets in it.
- **What leaves the machine.** Search terms go to Exa, and the sites opened see a normal visit. Researchers are told to put no code, internal names or secrets in a search. That is an instruction, not a guarantee, so the README says to check company rules first.
- **Cost.** At most 5 researchers, one extra round of at most 2, and one writer. The Exa-only setting stops the package from falling back to the paid OpenAI key in Pi.
- **In the container**, the package comes with the image, but `web-search.json` does not reach it. The only key there is the run's own model key, so on an OpenAI model a failed Exa search could use it. The build passes the Exa-only setting in.

## Testing

- Unit tests with fakes: a researcher and a writer get exactly their own tools, in both modes, and other helpers get no web tools; an unknown tool name in an agent file is ignored; `save_report` refuses a run that is unfinished, of another type or from another conversation, and refuses path characters; it keeps a report longer than the 48 KB message cap whole; a name already taken gets a number.
- One live run on Haiku 4.5 with a narrow question, only with the user's go.

## My calls, for the user to check

- Added while planning, after the design was approved: personas have no shell and cannot start subagents, `notesFrom`, and a report cut off at the model's output limit is refused, not saved.
- Reports go in `.pi/pstack/research/`, not a visible `reports/` folder.
- The research plan is shown but does not wait for approval.
- The branch builds on PR 4, because follow-ups come from it.
