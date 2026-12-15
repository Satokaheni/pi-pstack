# Agent isolation: agents run where GitHub credentials are not

Status: approved by the user on 2026-12-13. No code yet.

## Why

The rule is that Pi agents never merge a pull request or delete a remote branch. The user wants to keep seeing open PRs in the terminal, which means the extension itself keeps working with GitHub.

Today two things enforce that rule. The remote guard (`isForbiddenRemote` in `orchestrator-mode.ts`) reads each command's text. On top of that, agents run in an environment with the credentials removed (`withoutCredentials` in `credentials.ts`, used by `runner.ts` and `mechanics.ts`). Three review rounds showed this cannot reach "never". Agents run as the same OS user as the extension, so an agent that is trying to get around the rules can put the environment back, or read the credential store directly:

- the OS credential store: Git Credential Manager in Windows Credential Manager, or the desktop keyring on Linux;
- gh's keyring token;
- `~/.gitconfig` and `~/.ssh`;
- `~/.claude/.env`, which holds a `GITHUB_TOKEN`.

For now the user has added a GitHub ruleset (branch deletion blocked, one approval required before a merge) and the cheap fixes. This design is the later project: run every piece of agent work in an operating-system boundary where those credentials do not exist, so the rule holds even against an agent that is trying to break it.

## Goals

- Nothing that runs model-written text or model-written code can obtain a GitHub credential, whatever it runs.
- The extension keeps pushing branches, opening PRs, creating issues and reading PR state with the user's real credentials, outside the boundary.
- pstack hardcodes no machine details. It learns the container engine from the user's own harness files and from what answers on the machine. It proves isolation with a probe instead of trusting the setup.
- The user always knows whether agents are isolated right now.

## Non-goals

- The main session itself with orchestrator mode off. The user drives it, and it keeps the user's credentials and today's remote guard. (Decided in conversation: the user did not object.) The subagents it starts are isolated (section 1).
- Keeping the model API key secret from agents. An agent needs the key to call the model.
- Escapes from the container engine or its VM. The boundary is the engine's own.
- Windows-only toolchains, and a per-project switch to turn isolation off. The user's pstack runs on Linux, so agents get a Linux userland like the host's. (Decided: the user said "This is running on linux so don't worry".)

## Host

The user's pstack runs on **Linux**. On Linux, Docker and podman run natively with no VM, so engine startup is fast. The Windows machine this design was written on is a development box. The design still works there once an engine runs (through WSL2), and falls back to plain mode until then.

On Linux the GitHub credentials agents must not reach are:

- `~/.git-credentials` and any `credential.helper` store;
- gh's `~/.config/gh/hosts.yml`, or its token in the desktop keyring through the D-Bus session socket;
- `~/.ssh` and the ssh agent socket (`SSH_AUTH_SOCK`);
- `~/.gitconfig`, `~/.claude/.env`, and token environment variables.

The container gets none of these. It never gets the user's `$XDG_RUNTIME_DIR`, the D-Bus socket, the ssh or gpg agent sockets, or their environment variables. The probe (section 5) checks each one.

## Anti-goals

The design has failed, even if it works, if any of these happens:

- pstack shows "isolated" while a credential is reachable.
- Isolation depends on a model's judgment at run time. The check is plain code.
- A machine without Docker or podman becomes unusable without warning. It falls back visibly instead.

## What the Windows development box has today

Checked on 2026-12-13, read-only:

- Windows 11 Home 26H2, so there is no Windows Sandbox and no Hyper-V.
- Docker Desktop 4.98 is installed but its engine is down, because WSL is not installed. Podman is not installed.
- `A:\Program Files\Git` grants every signed-in user write access. That counted against the separate-user approach (below).

pstack does not install WSL, Docker or podman. The setup script reports what is missing, and pstack runs in plain mode until an engine answers.

## Approaches considered

1. **Containers, with the engine learned from the user's files (chosen).** An agent sees only what is mounted into it: no credential store, no home folder, no keyring or agent sockets, no desktop or clipboard. Startup is about 0.1 to 0.3 s per agent through `exec` into one long-lived container, and the image builds once at setup.
2. **A separate low-privilege user** (Windows or Linux). The tools and paths are the same, and there is no VM. But its safety rests on every folder the user runs programs from being locked against the second user, and the Windows box already has one that isn't (`A:\Program Files\Git`). On Windows a process started as another user also shares the user's desktop, so it could type into the user's terminal. Rejected: a container gives an allowlist of mounts instead of a denylist of the whole filesystem.
3. **A plain WSL distro.** By default WSL can start Windows programs as the user and mounts C: with the user's rights. Both are switched off inside the distro, so one mistake exposes everything. Containers on the same WSL install add a second wall. Rejected.
4. **Windows Sandbox.** Not available on Home. Rejected.
5. **AppContainer.** It runs on Home and blocks files, credentials and windows well, but Node, Git Bash and npm are unproven inside one, and launching it needs native code. Left for a later experiment.

## Design

### 1. What runs inside the boundary

All of the following. Leaving out any one of them breaks "never":

| What | Where it runs today |
|---|---|
| Every subagent Pi process, and the subagents it starts with `task` | `runner.ts` `SubagentManager.start` |
| A story's test command and its test files | `effects.ts` `runTests` → `mechanics.ts` `runCommand` |
| A reviewer's rerun command | `review.ts` `isProven` → `rerun` |
| The main session's bash while orchestrator mode is on | `index.ts` `spawnHook` |
| The main session's `read`, `grep`, `find` and `ls` while orchestrator mode is on | Pi's built-in tools, in the host process |
| Subagents started from the user's own session with orchestrator mode off, helpers included | `runner.ts`, today in the user's checkout or a host worktree |

**Subagents from the user's own session** are isolated too. (Decided: the user picked this.)

- **A `worktree: true` run** gets a worktree in the repo volume. It comes back as a branch through the bundle flow (section 4), and the host fetches it as `pstack/<name>`, as today.
- **A run without a worktree,** which today edits the checkout directly, starts in the volume from the checkout's `HEAD` plus its uncommitted changes. That means the tracked diff plus untracked files that git does not ignore, copied in as data. When it finishes, its changes come back as a patch, and the extension applies it to the checkout with `git apply --3way`.
  - git refuses paths under `.git/`.
  - If the user edited the same lines meanwhile, the conflict is reported, and the patch is saved under `~/.pi/agent/pstack/outbox/` so nothing is lost.
  - The user sees these edits when the run finishes, not while it works.
- **A read-only helper** reads the checkout through the read-only `/src` mount, uncommitted changes included, and writes nothing back.

The main session's file tools run against the container (`/src` and the volumes) through the tools' custom operations, as bash does. Otherwise the orchestrator model could read `~/.claude/.env` on the host and paste the token into its bash or a `task` prompt. (My call, from the builder check.)

MCP tools allowed through `orchestratorAllowTools` run in their own host processes and cannot be moved into the container. The status line names them: "isolated: docker (outside: <tool names>)".

The **issue writer** stops being a credentialed role. Its `submit_result` returns the epic and story issue texts. The extension creates the issues and links the sub-issues itself with `gh` and the user's credentials, the same way it already pushes and opens PRs. `credentials: stage === "issues"` (`orchestrator.ts`) goes away, along with `issueWriterProblem` and `ISSUE_WRITER_TOOLS`.

The remote guard and `withoutCredentials` stay as a second layer inside the container. They cost nothing and catch honest mistakes early with a clear reason.

### 2. Learning the engine from the user's harness files

At setup, and again when the recorded engine stops answering, pstack works out which engine to use. Neither the engine nor its path is written into the code.

1. **Read the user's harness files.** These are:
   - the old harness's instruction files: `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, and the project's `CLAUDE.md` and `AGENTS.md`;
   - the subagent folders: `~/.claude/agents/`, the project's `.claude/agents/`, and pstack's role files (`agents/*.md` plus the user's own roles folder);
   - `workflow.json`.

   pstack collects every mention of `docker` or `podman` as a command word, such as `podman compose up` or `rtk docker ps`, with its file and line. Today that finds `docker` in `~/.claude/CLAUDE.md` and `podman` in `agents/runtime-prover.md` and `agents/impl-planner.md`.
2. **Ask each engine whether it is running.** For each named engine, pstack runs `<engine> info` (resolved from PATH, with a 10 s timeout). An engine counts only if it answers and reports a Linux server.
3. **Pick one.** If one engine answers, it is chosen. If both answer, pstack takes the one the user's files mention more often, counting role files first, because they record the engine the user's projects are built around. Ties go to the one in the project's own files. If no named engine answers, pstack tries whichever of `docker` and `podman` is on PATH. If nothing answers, it uses plain mode.
4. **Record the choice.** It goes to `~/.pi/agent/pstack/isolation.json`, outside any repo: the engine, its resolved path, its version, the files and lines that named it, and the time. The setup step shows this to the user, and the user can override it with `"engine"` in that file.

The role files' own uses (`podman compose up`, `podman compose down`) are not rewritten. If the chosen engine is not the one a role file names, the setup step says so, so the user can fix the role file or install the other engine. Editing role files is the user's call.

### 3. The container

- **Image.** A `Containerfile` ships in pi-pstack. It contains node, git, bash, ripgrep, and the pinned Pi with pstack and the extensions from the user's `~/.pi/agent/settings.json`. pstack builds it with the chosen engine at setup and again when the Pi pins or pstack's version change. The tag is the hash of the Containerfile and the pins.
  - A project can name its own base image in `workflow.json` under a new `isolation.image` key. pstack then builds its layer on top of that image, so the project's toolchain (Python, Java, ...) is there.
- **One container per Pi session.** It starts on the first agent spawn and stops when the session ends. Each agent is an `<engine> exec` into it.
- **Flags:**
  - non-root user, `--cap-drop ALL`, `--security-opt no-new-privileges`;
  - no engine socket mounted;
  - default bridge network, never `--network host`;
  - no mount of anything under the user's profile except the folders listed below.
- **Model access.** Network egress is allowed. The Anthropic key goes in as an environment variable on `exec`, read from Pi's auth on the host. Inside, Pi's agent folder is generated: `settings.json` with the same pins and no `auth.json`. Other providers' keys go in only if a role's model needs them.
- **Writable cache.** A named volume `pstack-cache` for npm, bun and pip caches is shared across runs. The container's own home and `/tmp` are writable. The root filesystem is read-only.
- **Other host services.** The container can still reach services on the host (agentmemory on 3111). None of them holds a GitHub credential. The probe (section 5) checks that the host's credential paths are not among them.

### 4. Getting code in and out

Under this design the extension never runs git inside a tree an agent can write to. That turns the repository-config checks (`repoConfigProblem` and the hooks folder) from the main defense into a backstop.

- **In.** The host repo is mounted read-only at `/src`. Each repo gets a named volume `pstack-repo-<hash>` holding a clone that the container owns. On each story, the clone fetches the base from `/src` and adds a git worktree for the story inside the volume. The worktree no longer lives on the host as `<repo>-pstack/<name>`.
- **Out.** When a story is ready, an `exec` writes `git bundle create /outbox/<story>.bundle <base>..<branch>` to a bind-mounted host folder, `~/.pi/agent/pstack/outbox/<repo-hash>/`. The host then runs `git fetch <bundle> <branch>:<branch>` in its own repo with `trustedEnv`. A bundle is only data, and the host runs none of the agent's files.
- **Push and PR.** These are unchanged after the fetch: the extension pushes from the host repo with the user's credentials (`mechanics.ts`), opens the PR with `gh`, and reads PR state (`pr-state.ts`).
- **Checks on the worktree.** `worktreeProblem`'s `git status` and `rev-list` move inside the container and their results are passed back. So do `createWorktree` and `removeWorktree`.
- **Stacked stories.** Story 2's base is story 1's branch, which is already in the host repo after the fetch, so the clone gets it from `/src`.
- **Seeing the code.** The user sees the code on the host branch after the fetch, and in the PR. A command to open a story's tree from the volume is left to the builder.

**The epic folder and the host files agents read** (my call, from the builder check):

- **Epic folder.** Today agents write into `<repo>/.pi/pstack/epics/<slug>/` on the host: the spec, the plans, and `proof/<story>/`. Under isolation that folder lives in the repo volume. The host copies it out after each role run as data only: Markdown, logs and screenshots, which the host reads and never runs.
- **No writable mount into the host repo's `.pi/`.** Agents never get one. `workflow.json` and the role files live in that tree and decide the test command and `requireIsolation`.
- **Read-only mounts.** Each of these is mounted read-only at a fixed path: the role files, `pkgDir`'s skills, the lessons file, `~/.pi/agent/pstack/agents`, and the user's skill folders (`~/.pi/agent/skills`, `~/.agents/skills`, each only when it exists), for refresh (resume-refresh design). Briefs name those paths. Lessons the curator writes come back through `submit_result`, and the host appends them.

### 4b. Runtime proof under isolation

There is no container engine inside the agent container. Running one there would need privileges that weaken the wall, and running the prover's commands on the host would break "never". (Decided: the user picked gating.)

- **Proofs that need no container** work inside as now: a dev server, `curl`, a CLI call, a page load. The plan's ports are ports inside the agent container.
- **Proofs that need a container** (`podman compose up`, `docker run`, ...) are not possible inside. In a container epic, a plan whose proof needs one is recorded as `none`, with the reason "needs a container engine, which isolated agents do not have". The gate then asks the user to accept or reject the story, as it already does for `none`.
- **Configured `sandbox` targets** (a Databricks profile, say) use credentials from the user's home, which the container does not mount, so they are treated the same way: `none` plus the gate.
- **The planner and the reviewer learn this from their brief.** In a container epic, `briefs.ts` adds a line for the impl planner and impl reviewer saying that container and sandbox proofs are unavailable. Plan validation in `results.ts` turns a `local` proof whose commands start a container, or a `sandbox` proof, into `none` with that reason, instead of costing a round.
- **The role files keep their `podman compose` guidance** for plain-mode epics.

### 5. Proving isolation: the probe

The probe is plain code shipped in the image. pstack runs it through the same `exec` path at setup, at session start, and after the engine changes. Each check must fail for the probe to pass:

- a GitHub token in the environment (`GH_TOKEN`, `GITHUB_TOKEN` and the rest of `TOKEN_VARS`);
- `gh auth status` reporting any account;
- `git credential fill` for `https://github.com` returning a password;
- reading the user's `.gitconfig`, `.git-credentials`, `.ssh/`, `.config/gh/` or `.claude/.env` through any mount;
- reaching the D-Bus session socket, or the ssh or gpg agent sockets (`SSH_AUTH_SOCK`, `$XDG_RUNTIME_DIR`);
- reading a canary file the host writes to its home at session start, such as `~/.pi/agent/pstack/canary`;
- starting a Windows program (`cmd.exe`, `/mnt/c/...`), in case the engine's VM exposes WSL interop;
- writing to `/src`;
- a credential inside `/src`'s git config: a token in a remote URL, or `http.*.extraheader`.

If every check fails, the status is **isolated: <engine>**. If any check succeeds, pstack names it and uses plain mode.

### 6. Status and fallback

- The dashboard and `/pstack status` show one of three lines:
  - "isolated: docker", or "isolated: podman";
  - "not isolated: no container engine answered";
  - "not isolated: probe found <what>".
- **My call:** without isolation, pstack still runs agents in plain mode, which is today's defense plus the user's GitHub ruleset. A new `requireIsolation` setting in `workflow.json` (default `false`) makes pstack refuse to start agents instead. The user was asked this and has not answered; the default follows what they already accept today.
- Plain mode keeps every current defense, the host-side test runner included, so nothing regresses on machines without an engine.
- **The mode is fixed per epic** (my call, from the builder check). The epic state records `isolation: "container" | "plain"` when the epic starts.
  - If the engine stops answering, or the probe fails, during a container epic, the epic pauses with a message. It does not fall back, because its code lives in the volume.
  - A plain epic stays plain when an engine appears.
  - `recoverAfterRestart` reads the recorded mode.
  - No migration between modes is built.

### 7. Starting and stopping agents

- `runner.ts` builds the same `pi --mode json -p ...` arguments. In isolated mode it prefixes them with `<engine> exec -i -e ... -w <worktree in volume> <container>`. The prompt and role files go in through the outbox mount or stdin instead of a host temp path.
- The JSON event stream on stdout is unchanged, so `RunEvents` and the dashboard work as they do now.
- **Stop.** Killing the local engine client does not stop the process inside the container. Each run is started under a wrapper that records its PID in the container (`/run/pstack/<run id>.pid`), and stop runs `<engine> exec <container> kill -TERM -<pgid>`, then `-KILL` after 5 s.
- **Startup cost.**
  - per agent: about 0.1 to 0.3 s for `exec`;
  - first agent of a session: about 1 s to start the container;
  - image build at setup only;
  - engine start: none on Linux, where the engine runs natively. On Windows the VM cold start takes 10 to 30 s for Docker Desktop, and the dashboard says it is waiting.

### 8. What stays open

The container does not close these. The user's ruleset covers some of them:

- **GitHub Actions.** Code the extension pushes can run in Actions with the repo's `GITHUB_TOKEN`. The ruleset (deletion blocked, approval required) covers it. pstack's setup tells the user to set Actions' default token to read-only and to turn off "Allow GitHub Actions to create and approve pull requests". A pstack gate that holds a push whose diff touches `.github/workflows/` until the user says yes is left as an option for the builder to propose; it is not part of this design.
- **Agent-written code the user runs later.** For example, `npm test` on the fetched branch, run on the host by the user. That is the user's action.
- **The main session with orchestrator mode off** (non-goal above).

## Testing

- Unit tests with a fake engine:
  - engine discovery from fixture harness files (one engine named, both named, conflicting, none, engine named but not answering);
  - the probe's pass and fail reporting;
  - plain-mode fallback and `requireIsolation`;
  - the exec argument building;
  - stopping a run;
  - bundle fetch on the host with `trustedEnv`;
  - the issue writer's issues created by the extension from its result;
  - an own-session subagent's patch applied with `--3way`, a conflict reported and its patch kept;
  - a container-needing proof turned into `none` in a container epic.
- An integration test that runs only where an engine answers, and is skipped otherwise. It builds the image, runs the probe, and runs a one-line non-Pi command through `exec`.
- Nothing gets installed on the user's machine for testing; the user asked for that. No engine answers here today, so the integration test runs where one does. My call: a GitHub Actions job on an Ubuntu runner, which has Docker.
- Isolated mode turns itself on only on a machine where the probe has passed, so the first real use is also its check.
- No live Pi run without the user's go for that run, and then only Haiku 4.5 with `PSTACK_SUBAGENT_MODEL` pinned.

## Left to the builder

- The exact Containerfile, base image and where Pi's pins are read from.
- How the prompt and role files reach the container (outbox file or stdin).
- Volume and container naming, and cleaning up volumes for repos no longer used.
- How `/pstack status` and the dashboard word the status lines.
- A command to open a story's tree from the volume for viewing.
- Whether engine discovery runs in `setup/install.ps1`, in the extension at session start, or both. It must work from the extension alone, so a machine set up before this change picks it up.
