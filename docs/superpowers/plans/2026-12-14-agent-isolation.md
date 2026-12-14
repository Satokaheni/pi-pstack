# Agent Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every piece of agent work runs in a Docker or podman container that holds no GitHub credential, while the extension keeps pushing, opening PRs and creating issues on the host with the user's credentials.

**Architecture:**
- A `Sandbox` interface sits between pstack and everything that runs model-written text: subagent Pi processes, test and check commands, reviewer reruns, git reads in agent trees, and the orchestrator's own tools.
- Two implementations share it:
  - `PlainSandbox` is today's behaviour, unchanged.
  - `ContainerSandbox` runs one long-lived container per Pi session and per repo. It owns a clone in a named volume. Branches come out as `git bundle` files that the host fetches.
- An engine is learned from the user's harness files and checked by a probe. Each epic records the mode it started in.

**Tech Stack:** TypeScript run through jiti, `node:test`, typebox, Docker or podman CLI, POSIX sh inside the image. No new npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-isolation-design.md` (approved 2026-12-13). Read it before any task. Section numbers below refer to it.

## Global Constraints

**Environment and process:**
- Runtime: Node 22.19+. Tests run with `npm test` (`scripts/test.mjs`, which runs `node --import jiti/register --test test/*.test.ts`). For one file, run `node --import jiti/register --test test/<file>.test.ts`.
- `package.json` has peerDependencies only. Add no dependency.
- No live Pi run, and no `gh` or remote git call, in any test or step. A live Pi run needs the user's go for that run, and then uses only `--model anthropic/claude-haiku-4-5 --thinking off` with `PSTACK_SUBAGENT_MODEL=anthropic/claude-haiku-4-5:off`.
- Nothing is pushed without the user's explicit go.
- The worktree `pi-pstack-orchestrator` is shared with other sessions' uncommitted edits. Commit only the files your task touched, by path. End each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Style: tabs, the file's existing comment style (one line on why), typebox for schemas.

**Names and paths, verbatim:**
- Engine names are exactly `"docker"` and `"podman"`.
- Host files:
  - `~/.pi/agent/pstack/isolation.json`
  - `~/.pi/agent/pstack/canary`
  - `~/.pi/agent/pstack/outbox/<repo-hash>/`
  - `~/.pi/agent/pstack/image/` (the build context)
- Volumes: `pstack-cache` and `pstack-repo-<repo-hash>`.
- `<repo-hash>` is the first 12 hex characters of `sha256(realpath(mainRoot))`.
- Container paths:
  - `/src`: the main checkout, read-only.
  - `/work`: the repo volume. It holds `/work/repo.git`, `/work/trees/<name>`, `/work/runs/<id>` and `/work/epics/<slug>`.
  - `/outbox`: the host outbox for this repo, read-write.
  - `/cache`: the cache volume.
  - `/roles/user`: `~/.pi/agent/pstack/agents`, read-only.
  - `/opt/pstack`: pi-pstack, baked into the image.
- Container flags (section 3):
  - non-root `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only`, `--tmpfs /tmp`, `--tmpfs /home/agent`;
  - default bridge network;
  - never `--privileged`, never `--network host`, never an engine socket.

**Settings, timeouts and copy, verbatim:**
- `workflow.json` gets `requireIsolation` (boolean, default `false`) and `isolation` (object with an optional `image` string, default `{}`).
- Epic state gets `isolation?: "container" | "plain"`. A missing value means `"plain"`.
- Status lines (section 6):
  - `isolated: docker` and `isolated: podman`, with ` (outside: <tool names>)` appended when `orchestratorAllowTools` is non-empty;
  - `not isolated: no container engine answered`;
  - `not isolated: probe found <what>`.
- Proof reason (section 4b): `needs a container engine, which isolated agents do not have`.
- Timeouts:
  - `<engine> info`: 10 s;
  - stopping a run: TERM, then KILL after 5 s;
  - test and check commands: unchanged (`TEST_TIMEOUT`, `RERUN_TIMEOUT`).
- Environment passed into the container: only these, never anything else from the host environment:
  - names starting with `PSTACK_`;
  - `PSTACK_IN_SANDBOX=1`;
  - `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`, read from `~/.pi/agent/auth.json` entries of type `api_key`.

## Review Focus

1. **The engine dies mid-epic** (Docker Desktop quits, say). A container epic must pause with a message and must never fall back to running agent code on the host. Task 10 pins this.
2. **Model-written files in the exported epic folder.** A symlink, a `..` path, an absolute path or a huge file must not reach the host or be followed there. Task 9 pins this.
3. **Windows host paths in mounts.** For example `C:\Users\a b\repo`: a drive colon and a space. Mounts use `--mount type=bind,src=...,dst=...` so neither breaks the argument. Task 7 pins this.
4. **Stopping a run whose engine client or container is already gone.** The run is marked stopped, and nothing throws. Task 8 pins this.
5. **No usable model key.** If auth.json has no `api_key` for the run's provider (an OAuth login, or no entry), the run fails at start with a message that names the provider. It does not hang or start without a key. Task 8 pins this.

---

### Task 1: The issue writer drafts, and the extension creates the issues

The issues step loses its credentials (section 1). Plain mode gets this too.

**Files:**
- Modify:
  - `extensions/pstack/results.ts` (`IssuesResultSchema`)
  - `extensions/pstack/epic.ts` (`applyIssues`, the new `recordIssues`, the `Effect` union)
  - `extensions/pstack/effects.ts` (the new `create-issues` effect)
  - `extensions/pstack/orchestrator.ts:485-487` (drop `credentials`)
  - `extensions/pstack/runner.ts` (drop `SpawnOptions.credentials`; `childEnv` always strips)
  - `extensions/pstack/index.ts` (drop `ISSUE_WRITER_TOOLS`, the issues-step branch of `tool_call`, and `ISSUE_REASON`)
  - `extensions/pstack/orchestrator-mode.ts` (delete `issueWriterProblem` and `issueCommandProblem`)
  - `agents/issue-writer.md`
- Test:
  - `test/epic-steps.test.ts`
  - `test/wiring-core.test.ts`
  - `test/credentials.test.ts`
  - `test/orchestrator-mode.test.ts` (delete the issue-writer cases)

**Interfaces:**
- Produces:
  - `IssueDraft = { title: string; body: string }`.
  - `IssuesResultSchema = { epic: IssueDraft; stories: Record<string, IssueDraft> }`.
  - `Effect` gains `{ type: "create-issues"; epic: IssueDraft; stories: Record<string, IssueDraft> }`.
  - `recordIssues(state: EpicState, config: WorkflowConfig, epic: number, stories: Record<string, number>): Step`, which sets `epicIssue` and each `stories[id].issue`, then moves the phase as `applyIssues` does today.

- [ ] **Step 1: Write failing tests**
  - In `epic-steps.test.ts`, `"an issues result asks the extension to create the issues"`: `recordExit` with the issues step and drafts for every story returns one `create-issues` effect carrying those drafts. `state.epicIssue` stays undefined and the phase is unchanged.
  - The same file keeps the missing-story case, with drafts instead of numbers. It still notifies and does not move.
  - `"recordIssues stores the numbers and moves past the issues step"`.
  - In `wiring-core.test.ts`, `"create-issues runs gh issue create for the epic and each story, then links sub-issues"`. The fake `exec` records calls, in this order:
    1. `gh issue create --title <epic title> --body-file <f>`, with cwd `mainRoot`;
    2. the same for each story;
    3. `gh api repos/{owner}/{repo}/issues/<n> --jq .id` for each story;
    4. `gh api --method POST repos/{owner}/{repo}/issues/<epic>/sub_issues -F sub_issue_id=<id>`.

    Numbers are parsed from the URL that `gh issue create` prints. Afterwards the epic state holds the numbers.
  - In `credentials.test.ts`, replace `"subagents start without credentials; only a credentialed spawn keeps them"` with `"every subagent starts without credentials"`. `childEnv` never keeps `GH_TOKEN`.
- [ ] **Step 2:** Run the three files. They are expected to FAIL.
- [ ] **Step 3: Implement.**
  - `applyIssues` returns the `create-issues` effect.
  - `Effects.apply` handles it in a new `createIssues(effect): Promise<string[]>`. It writes each body to a temp file and calls `this.deps.exec("gh", ...)` in `this.host.mainRoot()`. Then it commits `recordIssues(...)`.
  - If a call fails, the step stays put and the notes name the failed call. Issues already created are listed by URL, so the user can close them before a retry.
  - Delete everything listed under Files that only served the credentialed issue writer.
  - Rewrite `agents/issue-writer.md`: it reads `.github/ISSUE_TEMPLATE/` with `read`, has no `gh`, and calls `submit_result` with the drafts.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"The issue writer drafts the issues; the extension creates them"`.

### Task 2: Credentialed calls run from the main checkout

In container mode the story tree is not on the host (section 4), so every push, `gh` call and `ls-remote` uses `mainRoot`. This is valid in plain mode too, because worktrees share refs.

**Files:**
- Modify: `extensions/pstack/effects.ts` (`openPr`, the draft push and `pr ready`, `goneBase`'s `ls-remote`)
- Test: `test/wiring-core.test.ts`

**Interfaces:**
- Consumes: `OrchestratorDeps.openPr(opts)` and `exec`, both unchanged.

- [ ] **Step 1:** Test `"pushes, PR calls and ls-remote run in the main checkout, not the story worktree"`. Using the fake `exec` and `openPr` from `wiring-helpers.ts`, assert that every recorded `cwd` for `git push`, `git ls-remote`, `gh pr create` and `gh pr ready` equals `mainRoot`.
- [ ] **Step 2:** Run it. Expected: FAIL, because the cwd is the worktree.
- [ ] **Step 3:** Pass `this.host.mainRoot()` as cwd at those four call sites.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"Credentialed git and gh calls run in the main checkout"`.

### Task 3: The Sandbox seam, with PlainSandbox (no behaviour change)

**Files:**
- Create: `extensions/pstack/sandbox.ts`
- Modify:
  - `extensions/pstack/effects.ts`: `runTests`, `runCheck`, `dirtyProblem`, `worktreeProblem`, `makeWorktree` and `removeWorktree` go through `this.host.sandbox()`.
  - `extensions/pstack/orchestrator.ts`: review reruns go through `this.sandbox().runCommand`, and `EffectHost.sandbox()`.
  - `extensions/pstack/runner.ts`: `SpawnOptions.sandbox`, with `start` using `launchPi` and `stop` using `stopRun`.
  - `extensions/pstack/duck.ts`: passes the session sandbox.
  - `extensions/pstack/index.ts`: builds `PlainSandbox` from deps, and the task tool awaits `createWorktree`.
  - `test/wiring-helpers.ts`
- Test: `test/sandbox.test.ts` (new), and the existing suite unchanged.

**Interfaces:**
- Produces, in `sandbox.ts`:
  ```ts
  export type SandboxMode = "plain" | "container";
  export interface Tree { branch: string; dir: string }
  export interface PiLaunch { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cleanup(): void }
  export interface Sandbox {
  	readonly mode: SandboxMode;
  	status(): string;
  	runCommand(command: string, dir: string, timeoutMs: number): Promise<CommandResult>;
  	/** A local, credential-free git read in an agent tree (status, rev-list, rev-parse). */
  	git(args: string[], dir: string): Promise<ToolOutput>;
  	createWorktree(mainRoot: string, label: string, id: string, base?: string): Promise<Tree>;
  	/** Undefined on success, else what failed. */
  	removeWorktree(mainRoot: string, tree: Tree): Promise<string | undefined>;
  	/** Makes `tree.branch` in the host repo match the agent tree. Throws with the reason. */
  	exportBranch(mainRoot: string, tree: Tree, since?: string): Promise<void>;
  	/** `files` maps a name (task.md, agent.md) to content; `args` builds Pi's arguments from the paths they got. */
  	launchPi(runId: string, files: Record<string, string>, cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): PiLaunch;
  	stopRun(runId: string, pid: number | undefined): void;
  	/** Copies the epic folder's agent-written files to the host epic folder. */
  	syncEpic(mainRoot: string, slug: string): Promise<void>;
  	/** The path an agent sees for a host path; the host path itself in plain mode. Throws for a path outside the mounts. */
  	toSandboxPath(hostPath: string): string;
  }
  export class PlainSandbox implements Sandbox {
  	constructor(deps: Pick<OrchestratorDeps, "runCommand" | "exec" | "createWorktree">);
  }
  ```
- `PlainSandbox`:
  - `status()` is `"not isolated"`;
  - `exportBranch` and `syncEpic` do nothing;
  - `toSandboxPath` is the identity;
  - `launchPi` is today's temp-file and `piInvocation` code;
  - `stopRun` is today's `taskkill` or SIGTERM-then-SIGKILL;
  - `git` wraps `deps.exec("git", ...)`.
- `EffectHost` gains `sandbox(): Sandbox`.
- `SpawnOptions` gains `sandbox?: Sandbox`, which defaults to a `PlainSandbox`.

- [ ] **Step 1:** `test/sandbox.test.ts`, `"PlainSandbox launches Pi with the prompt and agent files it wrote, and cleans them up"`: `args(paths)` receives existing `task.md` and `agent.md` paths, and `cleanup()` removes them.
- [ ] **Step 2:** Run it. Expected: FAIL (no module).
- [ ] **Step 3:** Implement `sandbox.ts` and move the code into it, then route every listed call site through it. `OrchestratorDeps` keeps `runCommand`, `exec` and `createWorktree`, so `wiring-helpers.ts` fakes still reach them through `PlainSandbox`.
- [ ] **Step 4:** `npm test`. Expected: PASS, with no existing test changed except for the async `createWorktree`.
- [ ] **Step 5:** Commit `"Route agent-facing work through a Sandbox; PlainSandbox keeps today's behaviour"`.

### Task 4: Learning the engine from the user's harness files

**Files:**
- Create: `extensions/pstack/engine.ts`
- Test: `test/engine.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Engine = "docker" | "podman";
  export interface HarnessFile { path: string; role: boolean; project: boolean }
  export interface Mention { engine: Engine; file: string; line: number; role: boolean; project: boolean }
  export interface IsolationRecord { engine?: Engine; enginePath?: string; version?: string; mentions: Mention[]; at: number }
  export function harnessFiles(o: { home: string; repoRoot: string; pkgDir: string; userAgentsDir: string }): HarnessFile[];
  export function findMentions(files: (HarnessFile & { text: string })[]): Mention[];
  export function pickEngine(mentions: Mention[], answering: Engine[], onPath: Engine[]): Engine | undefined;
  export function engineAnswers(engine: Engine, run?: ExecLike): Promise<{ path: string; version: string } | undefined>;
  export function readIsolation(home: string): IsolationRecord | undefined;
  export function writeIsolation(home: string, record: IsolationRecord): void;
  /** The recorded engine if it still answers, else discovery again (written back). */
  export function resolveEngine(o: { home: string; repoRoot: string; pkgDir: string; userAgentsDir: string; run?: ExecLike; now: () => number }): Promise<IsolationRecord>;
  ```
- `ExecLike` is `(file: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string }>`.
- `harnessFiles` lists, in section 2's order:
  - `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, `~/.claude/agents/*.md`;
  - `<repo>/CLAUDE.md`, `<repo>/AGENTS.md`, `<repo>/.claude/agents/*.md` (project: true);
  - `<pkgDir>/agents/*.md` and `<userAgentsDir>/*.md` (role: true);
  - `<repo>/workflow.json` and `<repo>/.pi/pstack/workflow.json` (project: true).
- A mention is a command word: `/(?:^|[\s`$(;|&])(?:rtk\s+)?(docker|podman)(?=\s+[a-z])/gm`.
- `engineAnswers`:
  - docker: `docker info --format {{.OSType}}`;
  - podman: `podman info --format {{.Host.OS}}`.
  - It answers only on exit 0 with output `linux`, within 10 s. The version comes from `<engine> version --format {{.Client.Version}}`, and the path from `where`/`which`.

- [ ] **Step 1: Tests in `test/engine.test.ts`.**
  - `"finds docker and podman as command words, with file and line"`: `podman compose up` and `rtk docker ps` count; `Dockerfile`, `docker-compose` and `podman.io` do not.
  - `"picks the only engine that answers"`.
  - `"with both answering, role-file mentions win, then project files break a tie"`.
  - `"falls back to an engine on PATH when no named engine answers"`.
  - `"returns undefined when nothing answers"`.
  - `"engineAnswers needs exit 0 and linux"`, using a fake `ExecLike`.
  - `"resolveEngine keeps a recorded engine that still answers and rediscovers one that does not"`, with a temp home.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement as specified.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit `"Learn the container engine from the user's harness files"`.

### Task 5: The image: Containerfile, helpers and build

**Files:**
- Create:
  - `sandbox/Containerfile`
  - `sandbox/run-agent.sh`
  - `sandbox/stop-agent.sh`
  - `sandbox/export-files.mjs`
  - `extensions/pstack/image.ts`
- Test: `test/image.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ImageInputs { piVersion: string; packages: string[]; pkgDir: string; base?: string }
  /** Writes ~/.pi/agent/pstack/image/ and returns its tag pstack-agent:<first 12 hex of sha256 over every context file's path and bytes>. */
  export function buildContext(home: string, inputs: ImageInputs): { dir: string; tag: string; skipped: string[] };
  export function ensureImage(engine: Engine, enginePath: string, ctx: { dir: string; tag: string }, base: string | undefined, run?: ExecLike): Promise<void>;
  export function piVersion(): string; // from @earendil-works/pi-coding-agent/package.json, resolved from this module
  ```
- **The Containerfile:**
  - `ARG BASE=node:22-bookworm-slim`, `FROM ${BASE}`.
  - `COPY --from=node:22-bookworm-slim` of `node` and `npm` when the base has none. Alpine bases are not supported, and the build fails with that message.
  - `apt-get install git bash ripgrep ca-certificates`.
  - A user `agent` with uid 1000.
  - `npm install -g @earendil-works/pi-coding-agent@<piVersion>`.
  - pi-pstack copied to `/opt/pstack`, then `pi install /opt/pstack` and `pi install` for each `npm:` package in `~/.pi/agent/settings.json`.
  - Local-folder packages other than pi-pstack go into `skipped`, which the setup step reports.
  - `run-agent.sh`, `stop-agent.sh`, `export-files.mjs` and `probe.mjs` (Task 6) in `/opt/pstack/sandbox/`.
- **`run-agent.sh <runId> <cmd...>`**: `setsid`, writes its pgid to `/tmp/pstack-runs/<runId>.pgid`, then `exec`s the command.
- **`stop-agent.sh <runId>`**: `kill -TERM -<pgid>`, then `kill -KILL -<pgid>` after 5 s. It exits 0 when there is no pgid file.
- **`export-files.mjs <root> <relpath...>`**: prints JSON `{ files: { path, base64 }[], skipped: { path, why }[] }`, regular files only.
  - It does not follow symlinks (`lstat`). It skips symlinks, hard-linked files (`nlink > 1`), paths with `..` or absolute paths, any file over 10 MiB, and anything past 50 MiB in total.

- [ ] **Step 1: Tests.**
  - `"the image tag changes when any context file changes and not otherwise"`.
  - `"local packages other than pi-pstack are skipped and reported"`.
  - `"the Containerfile pins Pi's version and installs each npm package"`: read the generated file.
  - `"export-files skips symlinks, .., absolute paths and oversized files"`: run the script with `node` against a temp tree on the host. It is plain Node, so it runs anywhere.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Copying local packages skips `node_modules` and `.git`.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit `"The agent image: Containerfile, run, stop and export helpers"`.

### Task 6: The probe

**Files:**
- Create: `sandbox/probe.mjs` and `extensions/pstack/probe.ts`
- Test: `test/probe.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Writes ~/.pi/agent/pstack/canary with a fresh random token and returns the token. */
  export function writeCanary(home: string): string;
  /** Parses probe.mjs's JSON output: { found: string[] }. Unparseable output counts as found: ["the probe gave no result"]. */
  export function parseProbe(stdout: string): string[];
  export function probeStatus(engine: Engine, found: string[], outside: string[]): string; // the section 6 status lines
  ```
- **`probe.mjs`** runs as the agent user, with `PSTACK_CANARY=<token>` in its environment. Each check that succeeds adds a short phrase to `found`:
  - each env name in `TOKEN_VARS` plus `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR`: `"<NAME> is set"`;
  - `gh auth status` exiting 0: `"gh is logged in"`;
  - `printf 'protocol=https\nhost=github.com\n\n' | git credential fill` printing a `password=` line: `"git has a github.com credential"`;
  - any readable path ending in `.gitconfig`, `.git-credentials`, `.ssh`, `.config/gh` or `.claude/.env` under the bind mounts listed in `/proc/self/mountinfo`: `"<path> is readable"`;
  - the canary token found in any file under those bind mounts (at most 20,000 files): `"the host home is mounted"`;
  - `/mnt/c` existing, or `cmd.exe` running: `"Windows programs can run"`;
  - a successful write test in `/src`: `"/src is writable"`;
  - `git -C /src config --get-regexp` matching `url\..*|remote\..*\.url=.*@|http\..*extraheader`: `"a credential in /src's git config"`;
  - a file under `/src` that git ignores (`git -C /src ls-files --others --ignored --exclude-standard`) and contains `ghp_`, `github_pat_` or `gho_`: `"a GitHub token in /src/<file>"`. (My addition, from writing this plan: the spec mounts the whole checkout, ignored `.env` files included.)

- [ ] **Step 1: Tests.**
  - `"parseProbe reads found and treats garbage as a failure"`.
  - `"probeStatus gives the section 6 lines"`, covering all three shapes and the `(outside: ...)` suffix.
  - `"the probe finds a planted token, a .git-credentials file and a canary"`: run `node sandbox/probe.mjs` on the host with env `PSTACK_PROBE_ROOTS=<temp dir>`, a test-only override for the bind-mount list. Assert the three phrases.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit `"The isolation probe"`.

### Task 7: ContainerSandbox: the container and its commands

**Files:**
- Create: `extensions/pstack/container.ts`
- Test: `test/container.test.ts`

**Interfaces:**
- Consumes:
  - `Engine` and `ExecLike` (Task 4);
  - `Sandbox`, `Tree` and `PiLaunch` (Task 3);
  - `/opt/pstack/sandbox/*` (Task 5).
- Produces:
  ```ts
  export interface ContainerConfig {
  	engine: Engine; enginePath: string; image: string;
  	name: string;            // pstack-<repo-hash>-<pid>
  	repoHash: string; mainRoot: string; outbox: string;
  	readOnly: { host: string; sandbox: string }[];  // /roles/user, and the lessons file's folder when outside mainRoot
  	keys: Record<string, string>;  // ANTHROPIC_API_KEY / OPENAI_API_KEY
  	outside: string[];             // orchestratorAllowTools, for status()
  }
  export function repoHash(mainRoot: string): string;
  export function runArgs(c: ContainerConfig): string[];
  export function execArgs(c: ContainerConfig, o: { dir: string; env: Record<string, string>; interactive: boolean }, command: string[]): string[];
  export function sandboxEnv(env: NodeJS.ProcessEnv, keys: Record<string, string>): Record<string, string>;
  export class ContainerSandbox implements Sandbox {
  	constructor(c: ContainerConfig, run?: ExecLike);
  	ensureStarted(): Promise<void>;   // inspect, else run -d; idempotent
  	shutdown(): Promise<void>;        // rm -f the container; volumes stay
  }
  ```
- **`runArgs`** produces:
  - `run -d --name <name> --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /home/agent`;
  - `--mount type=volume,src=pstack-cache,dst=/cache` and `--mount type=volume,src=pstack-repo-<hash>,dst=/work`;
  - `--mount type=bind,src=<mainRoot>,dst=/src,readonly` and `--mount type=bind,src=<outbox>,dst=/outbox`;
  - one `--mount type=bind,src=...,dst=...,readonly` for each `readOnly` entry;
  - `-e HOME=/home/agent -e npm_config_cache=/cache/npm`;
  - then `<image> sleep infinity`.
- **Every other method** is `exec` into it:
  - `runCommand`: `bash -c <command>` with `-w <dir>`, through `run-agent.sh` under a fresh run id, so a timeout can kill the group.
  - `git`: `git <args>` with `-w <dir>` and `-c safe.directory=*`.
- **`status()`** is `isolated: <engine>`, plus ` (outside: ...)` when `outside` is non-empty.
- **`toSandboxPath`:** `mainRoot/...` maps to `/src/...`, each `readOnly` host maps to its sandbox path, and anything else throws `"<path> is outside the sandbox"`.

- [ ] **Step 1: Tests.**
  - `"runArgs carries every required flag and no forbidden one"`: assert each Global Constraints flag is present, and that `--privileged`, `--network`, `docker.sock` and `podman.sock` are absent.
  - `"mounts survive a Windows path with a drive colon and a space"`: with `mainRoot = "C:\\Users\\a b\\repo"`, exactly one argument contains it, and it is the `--mount` value.
  - `"no mount reaches the home folder except the listed ones"`.
  - `"sandboxEnv passes PSTACK_ names and the keys only"`: `GH_TOKEN`, `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and `PATH` are dropped.
  - `"runCommand execs bash -c in the tree through run-agent.sh and kills the group on timeout"`, with a fake `ExecLike`.
  - `"toSandboxPath maps the checkout and read-only mounts and refuses the rest"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. `launchPi`, `stopRun`, the worktree methods, `exportBranch` and `syncEpic` throw `"not implemented yet"` until Tasks 8 and 9. Nothing reaches them before Task 10 wires the container in.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit `"ContainerSandbox: one hardened container per session, commands by exec"`.

### Task 8: ContainerSandbox: starting and stopping Pi runs

**Files:**
- Modify: `extensions/pstack/container.ts` (`launchPi`, `stopRun`), and `extensions/pstack/runner.ts` (a run inside the sandbox never wraps again)
- Test: `test/container.test.ts`

**Interfaces:**
- **`launchPi`:**
  - It writes `files` to `<outbox>/runs/<runId>/` and passes `args({ "task.md": "/outbox/runs/<runId>/task.md", ... })`.
  - It returns `{ command: enginePath, args: execArgs(c, { dir: cwd, env: sandboxEnv(env, keys), interactive: true }, ["/opt/pstack/sandbox/run-agent.sh", runId, "pi", ...piArgs]), cwd: mainRoot, env: withoutCredentials(USER_ENV, emptyGhConfigDir()), cleanup }` (the engine client is a host process and needs the host env; only the `-e` names reach the container).
  - `cleanup` removes the run folder.
- **`stopRun(runId, pid)`** runs `exec <name> /opt/pstack/sandbox/stop-agent.sh <runId>`, then kills the local client pid. It never throws.
- **Missing key:** if the run's provider has no key, `launchPi` throws `"<provider> has no API key in ~/.pi/agent/auth.json (an OAuth login cannot be passed into the container)"`. The provider is the run's model prefix, or Pi's `defaultProvider`.
- **No double wrapping:** in `runner.ts`, when `process.env.PSTACK_IN_SANDBOX === "1"`, the default sandbox is `PlainSandbox`. Nested `task` runs inside the container spawn natively there.

- [ ] **Step 1: Tests.**
  - `"launchPi writes the brief to the outbox and runs pi through run-agent.sh by exec"`.
  - `"launchPi refuses a provider without an api_key, naming it"`: the Review Focus 5 case.
  - `"stopRun on a vanished container or client does not throw"`: the Review Focus 4 case. The fake `ExecLike` returns code 1, and the pid does not exist.
  - `"inside the sandbox, subagents launch natively"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. In `SubagentManager.start`, a `launchPi` that throws ends the run as `failed`, with that message as `error`.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit `"Pi runs start and stop inside the container"`.

### Task 9: Code in and out: volume clone, worktrees, bundles and the epic folder

**Files:**
- Modify:
  - `extensions/pstack/container.ts` (`createWorktree`, `removeWorktree`, `exportBranch`, `syncEpic`)
  - `extensions/pstack/orchestrator.ts`: `syncEpic` after every role run; `exportBranch` after an author run that passes `worktreeProblem`; `mkdirSync` of `plans` and `proof` goes through the sandbox.
  - `extensions/pstack/effects.ts`: `exportBranch` before every push.
  - `extensions/pstack/briefs.ts`: `extensionFacts` takes `toPath: (host: string) => string` and applies it to every path it prints.
- Test: `test/container.test.ts`, `test/briefs.test.ts`, `test/wiring-core.test.ts`

**Interfaces:**
- **In.**
  - The first use runs `git clone --bare /src /work/repo.git` with `-c safe.directory=*`.
  - Each `createWorktree` runs `git -C /work/repo.git fetch /src +refs/heads/*:refs/src/heads/* +refs/remotes/origin/*:refs/src/origin/*`, then `git -C /work/repo.git worktree add -b <branch> /work/trees/<name> <start>`.
  - `start` comes from `sandboxStartPoint(hostRef: string): string`:
    - `origin/x` becomes `refs/src/origin/x`;
    - a host branch `b` becomes `refs/src/heads/b`;
    - a 40-character sha passes through.
  - Names and branches follow `runner.ts` today (`pstack/<slug>-<id>`).
- **Out.**
  - `exportBranch` runs `exec git -C <dir> bundle create /outbox/<branch with / as __>.bundle refs/heads/<branch> ^<since>` (without `^<since>` when there is none).
  - The host then runs `deps.exec("git", ["fetch", <bundle path>, "+refs/heads/<branch>:refs/heads/<branch>"], mainRoot)`, through `runTool`, so the trusted config and checks apply. The bundle is deleted afterwards.
- **The epic folder.**
  - `syncEpic` runs `exec node /opt/pstack/sandbox/export-files.mjs /work/epics/<slug> spec.md plans proof curator`.
  - The host writes each returned file under `epicDir(mainRoot, slug)`, after checking that `path.resolve(dest)` stays inside it.
  - Skipped entries are listed in the run's report lines.
- **Briefs.** In container mode, briefs name `/work/epics/<slug>/...` for the spec, plans and proof folder. The lessons file becomes `/src/.pi/pstack/lessons-learned.md`. User roles become `/roles/user/...`. Skills become `/opt/pstack/skills/...`.

- [ ] **Step 1: Tests.**
  - `"createWorktree fetches from /src and adds the tree from the mapped start point"`.
  - `"sandboxStartPoint maps origin refs, host branches and shas"`.
  - `"exportBranch bundles in the container and force-fetches into the host repo from mainRoot"`.
  - `"syncEpic writes regular files only and refuses an escaping path"`: the Review Focus 2 case. The fake `exec` returns a JSON listing with `../x`, and it is not written.
  - `"container briefs print sandbox paths"`, in `briefs.test.ts`.
  - `"a push exports the branch first"`, in `wiring-core.test.ts`, with a fake sandbox.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"Agent code lives in a volume and comes out as bundles; the epic folder comes out as data"`.

### Task 10: Choosing the sandbox: session start, epic mode, pausing, `requireIsolation` and `/isolation`

**Files:**
- Create: `extensions/pstack/isolation.ts`
- Modify:
  - `extensions/pstack/workflow.ts`: schema and defaults gain `requireIsolation: false` and `isolation: {}`, with `isolation` as `Type.Object({ image: Type.Optional(Type.String()) }, { additionalProperties: false })`.
  - `workflow.json`
  - `extensions/pstack/epic.ts`: `EpicState.isolation`, set by `startEpic(..., isolation)`.
  - `extensions/pstack/orchestrator.ts`
  - `extensions/pstack/index.ts`
  - `extensions/pstack/dashboard.ts`: `EpicView.isolation: string`, shown on the epic line.
  - `extensions/pstack/store.ts`: `loadActiveEpic` defaults a missing `isolation` to `"plain"`.
- Test: `test/isolation.test.ts`, `test/workflow.test.ts`, `test/wiring.test.ts`, `test/dashboard.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Chosen { sandbox: Sandbox; status: string }
  /** resolveEngine, ensureImage, ensureStarted, writeCanary, probe. Any failure or probe hit gives PlainSandbox with the reason as status. */
  export function chooseSandbox(o: { home: string; mainRoot: string; pkgDir: string; config: WorkflowConfig; deps: OrchestratorDeps; run?: ExecLike }): Promise<Chosen>;
  /** Why this epic cannot run now, if it cannot. */
  export function epicSandboxProblem(epicMode: SandboxMode, current: Chosen, requireIsolation: boolean): string | undefined;
  ```
- **When `chooseSandbox` runs.** It runs once per main-session core, in the background at session start. While it runs, pstack keeps the plain sandbox and the status `checking isolation...`.
- **The orchestrator's `sandbox()`** is the chosen one for a container epic, and `PlainSandbox` for a plain epic. Its own-session use is Task 13.
- **`epicSandboxProblem`:**
  - A container epic with a plain current sandbox gives `"This epic runs in a container, and none is available now (<status>). It is paused until the engine answers; type /isolation to check again."`.
  - A new epic, or a plain one, with `requireIsolation` and a plain current sandbox gives `"requireIsolation is on in workflow.json and agents are not isolated (<status>)."`.
  - `roleTask` refuses with this text, and every effect that runs a command checks it first.
- **`/isolation`** reruns `chooseSandbox`. It prints the status, the engine with the files and lines that named it, any skipped packages, and, when the chosen engine differs from one a role file names, `"Your role files use <other> (<file:line>); agents will use <engine>."`
- **On quit,** `session_shutdown` with reason `quit` calls `shutdown()` on a `ContainerSandbox`.

- [ ] **Step 1: Tests.**
  - `"chooseSandbox gives the container when the probe finds nothing"`.
  - `"chooseSandbox falls back with 'not isolated: probe found <what>'"`.
  - `"chooseSandbox falls back with 'not isolated: no container engine answered'"`.
  - `"a container epic pauses when the engine is gone and resumes when it answers"`: the Review Focus 1 case. `roleTask` returns the pause text, and no `runCommand` reaches `PlainSandbox`.
  - `"requireIsolation refuses agents in plain mode"`.
  - `"a plain epic stays plain when an engine appears"`.
  - `"an epic saved without isolation loads as plain"`.
  - `"workflow.json accepts requireIsolation and isolation.image and rejects unknown isolation keys"`.
  - `"the dashboard shows the isolation status"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"Pick the sandbox per session, fix it per epic, and show it"`.

### Task 11: Runtime proofs that need a container are gated in container epics

**Files:**
- Modify:
  - `extensions/pstack/briefs.ts`: in a container epic, the plan, review and proof briefs get the line `"Agents run in an isolated container: proofs that start a container (podman, docker, compose) and sandbox targets are not available. Plan those as none with the reason: needs a container engine, which isolated agents do not have."`.
  - `extensions/pstack/results.ts`: `validatePlan(plan, config, mode)`.
  - `extensions/pstack/epic.ts`: `applyPlan` stores the converted plan.
- Test: `test/results.test.ts`, `test/briefs.test.ts`

**Interfaces:**
- **`validatePlan(plan: PlanResult, config: WorkflowConfig, mode: SandboxMode): { plan: PlanResult; problems: string[] }`.** In `"container"` mode:
  - a `sandbox` plan becomes `{ ...plan, proofMethod: "none", proofDetail: "needs a container engine, which isolated agents do not have", sandboxTarget: undefined }`;
  - so does a `local` plan whose `proofDetail` matches `/\b(docker|podman)\b|\bcompose\b/`.
  - Neither of these is a problem.

- [ ] **Step 1: Tests.**
  - `"in a container epic a compose proof becomes none with the fixed reason"`.
  - `"in a container epic a sandbox proof becomes none"`.
  - `"in a plain epic nothing changes"`.
  - `"container briefs tell planners and provers which proofs are unavailable"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement, and update the callers of `validatePlan`.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"Container epics gate container and sandbox proofs"`.

### Task 12: The main session's tools in orchestrator mode go through the container

**Files:**
- Create: `extensions/pstack/sandbox-tools.ts`
- Modify: `extensions/pstack/index.ts`: bash, powershell, read, grep, find and ls registration.
- Test: `test/sandbox-tools.test.ts`, `test/wiring.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function bashOperations(s: ContainerSandbox): BashOperations;   // exec bash -c, streaming onData, abort kills the group
  export function readOperations(s: ContainerSandbox): ReadOperations;   // readFile: exec cat; access: exec test -r
  export function lsOperations(s: ContainerSandbox): LsOperations;       // exec node -e over fs, one JSON reply
  export function findOperations(s: ContainerSandbox): FindOperations;   // exec rg --files -g <pattern>, limit applied
  /** grep's execute: runs rg in the container with the tool's flags and returns rg's text output, truncated as the built-in does. */
  export function containerGrep(s: ContainerSandbox): ToolDefinition["execute"];
  ```
- **When they apply.** These replace the tools' operations only while orchestrator mode is on and the current epic's sandbox (or, with no epic, the session's) is a `ContainerSandbox`.
- **Paths** given by the model go through `toSandboxPath`. `/work/...` paths pass through unchanged. Anything else is refused with `"<path> is outside the sandbox"`.
- **PowerShell** in orchestrator mode with a container is refused with `"use bash: in an isolated session the shell runs in a Linux container"`.

- [ ] **Step 1: Tests.**
  - `"orchestrator-mode bash runs in the container"`.
  - `"read and ls map host paths under the checkout to /src"`.
  - `"a path outside the checkout is refused"`: try `~/.claude/.env`.
  - `"with orchestrator mode off the tools stay local"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"In an isolated session the orchestrator's tools run in the container"`.

### Task 13: Subagents from the user's own session are isolated

**Files:**
- Modify:
  - `extensions/pstack/index.ts`: the `task` tool, using the session's chosen sandbox.
  - `extensions/pstack/container.ts`: `startInPlace` and `finishInPlace`.
- Test: `test/container.test.ts`, `test/wiring.test.ts`

**Interfaces:**
- Produces, on `ContainerSandbox`:
  ```ts
  /** Copies the checkout's HEAD, tracked diff and non-ignored untracked files into /work/runs/<id>, commits them as the start. Returns the tree dir. */
  startInPlace(mainRoot: string, cwd: string, id: string): Promise<string>;
  /** Writes the run's changes since its start as <outbox>/runs/<id>/result.patch and applies it to the checkout with git apply --3way --binary through deps.exec. Returns report lines; on a conflict, says so and names the kept patch. */
  finishInPlace(mainRoot: string, id: string): Promise<string[]>;
  ```
- **Getting the start state in.**
  - Host side: `git diff --binary HEAD` and `git ls-files --others --exclude-standard -z` are written to `<outbox>/runs/<id>/start.patch` and `start-files.json` (base64, using the Task 5 limits).
  - Container side:
    1. `git fetch /src HEAD:refs/src/HEAD`
    2. `git worktree add --detach /work/runs/<id> refs/src/HEAD`
    3. `git apply --binary start.patch`
    4. write the files
    5. `git add -A && git commit -m pstack-start`
  - The result patch is `git add -A && git diff --cached --binary <start>`.
- **What each kind of run does:**
  - **`worktree: true` runs** use `createWorktree`. When the run is done, `exportBranch` runs, so `pstack/<name>` appears in the host repo.
  - **In-place runs** start with `startInPlace`. When the run is done or stopped, `finishInPlace` runs, and its lines are added to the report.
  - **Read-only helpers** get `cwd = toSandboxPath(cwd)` and nothing else.

- [ ] **Step 1: Tests.**
  - `"an in-place run starts from HEAD plus uncommitted and untracked files"`, with a fake exec; assert the files sent.
  - `"its patch is applied with --3way, and a conflict keeps the patch and says where"`.
  - `"a worktree run's branch is exported to the host when it finishes"`.
  - `"a read-only helper runs at /src"`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `"Own-session subagents run in the container; edits come back as a patch"`.

### Task 14: The real-engine test, CI and the README

**Files:**
- Create: `test/container.integration.test.ts` and `.github/workflows/integration.yml`
- Modify: `README.md` (a new "Agent isolation" section)

**Interfaces:**
- **The integration test** runs only when `engineAnswers` finds an engine. Otherwise it is `test.skip` with the reason. It:
  1. builds the image from a context with a dummy npm package list;
  2. starts a `ContainerSandbox` on a temp repo;
  3. runs the probe and expects `found` to be `[]`;
  4. runs `runCommand("echo ok", ...)`;
  5. creates a worktree, commits a file inside it, runs `exportBranch`, and checks the branch exists in the temp host repo;
  6. calls `shutdown()` and removes the volume.

  It starts no Pi.
- **The CI workflow** runs on `ubuntu-latest`: `actions/setup-node` with Node 22, `npm install -g @earendil-works/pi-coding-agent@<piVersion>`, `PI_NODE_MODULES=$(npm root -g)`, then `npm test`. Docker is on the runner. It runs on `pull_request` and `workflow_dispatch`, and asks for `permissions: contents: read`.
- **The README section** covers:
  - what is isolated, and the status lines;
  - `/isolation`;
  - `requireIsolation` and `isolation.image`;
  - that pstack installs no engine;
  - what stays open (section 8): Actions tokens, with the advice to set the default workflow token to read-only and to turn off "Allow GitHub Actions to create and approve pull requests"; code you run yourself; the main session with orchestrator mode off; ignored secret files in the checkout, which the probe flags.

- [ ] **Step 1:** Write the test. Run `npm test` on this machine. Expected: PASS, with the integration test SKIPPED ("no container engine answered").
- [ ] **Step 2:** Write the workflow and the README section.
- [ ] **Step 3:** Commit `"Real-engine integration test, CI on Ubuntu, README section"`. Do not push: pushing needs the user's go, and the workflow first runs on GitHub after that push.
