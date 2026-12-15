import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, beforeEach, test } from "node:test";
import { detectTestCommand, resolveTestCommand } from "../extensions/pstack/briefs.ts";
import { ContainerSandbox } from "../extensions/pstack/container.ts";
import { cores } from "../extensions/pstack/core.ts";
import { startEpic, type EpicState } from "../extensions/pstack/epic.ts";
import { agentImageTag, type Chosen } from "../extensions/pstack/isolation.ts";
import type { CommandResult, ToolOutput } from "../extensions/pstack/mechanics.ts";
import { type PiLaunch, PlainSandbox, type Sandbox, SandboxPaused, type Tree } from "../extensions/pstack/sandbox.ts";
import { SubagentManager, type SubagentRun } from "../extensions/pstack/runner.ts";
import { DEFAULT_STEPS, type Steps } from "../extensions/pstack/steps.ts";
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { ALL_MODELS, dirs, fakeContainer, type FakeManager, freshDirs, git, readState, removeDirs, saveSmall, setup, story } from "./wiring-helpers.ts";
import { SMALL } from "./workflow-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

test("registers epic, approve, auto, orchestrator, story", () => {
	const { tools, commands } = setup();
	assert.ok(tools.has("epic"));
	for (const name of ["approve", "auto", "orchestrator", "story", "replan"]) assert.ok(commands.has(name), name);
	assert.ok(!tools.has("submit_result"));
});

test("orchestrator mode drops edit and write", async () => {
	const { start, activeCalls } = setup();
	await start();
	const last = activeCalls.at(-1) as string[];
	assert.ok(last.includes("read") && last.includes("task"));
	assert.ok(!last.includes("edit") && !last.includes("write"));
});

test("bash write blocked in orchestrator mode", async () => {
	const { start, emit, command, ctx, active } = setup();
	await start();
	const call = { type: "tool_call", toolName: "bash", toolCallId: "t1", input: { command: "echo x > f" } };
	const blocked = (await emit("tool_call", call, ctx)) as { block: boolean; reason: string };
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /task/);
	assert.match(blocked.reason, /role/);
	assert.equal(await emit("tool_call", { ...call, input: { command: "git status" } }, ctx), undefined);
	await command("orchestrator", "off");
	assert.equal(await emit("tool_call", call, ctx), undefined);
	assert.ok(active().includes("edit") && active().includes("write"));
});

test("role-less task runs readonly in orchestrator mode", async () => {
	const { start, tool, manager } = setup();
	await start();
	const text = await tool("task", { description: "look around", prompt: "list files" });
	assert.match(text, /Started subagent/);
	assert.equal(manager.started[0].readonly, true);
});

test("role task refuses model param", async () => {
	const { start, tool } = setup();
	await start();
	const text = await tool("task", { role: "code-writer", story: "s1", model: "opus", description: "x", prompt: "y" });
	assert.match(text, /model/);
	assert.match(text, /role/);
});

test("missing role model fails loudly", async () => {
	const { start, tool, manager } = setup(ALL_MODELS.filter((m) => m !== "openai/gpt-6-sol"));
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	const text = await tool("task", { role: "spec-reviewer", description: "review spec", prompt: "review" });
	assert.match(text, /spec-reviewer/);
	assert.match(text, /openai\/gpt-6-sol/);
	assert.match(text, /spec-reviewer\.md/);
	assert.equal(manager.started.length, 0);
});

test("second epic refused", async () => {
	const { start, tool } = setup();
	await start();
	const first = await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	assert.match(first, /2026-12-12-checkout-flow/);
	const second = await tool("epic", { action: "start", name: "Other thing", size: "small" });
	assert.match(second, /Checkout flow/);
	assert.match(second, /refused|already/i);
	const status = await tool("epic", { action: "status" });
	assert.match(status, /2026-12-12-checkout-flow/);
	assert.match(readFileSync(join(dirs.repo, ".git", "info", "exclude"), "utf8"), /\.pi\/pstack\//);
});

test("the main checkout excludes .pi/pstack/ as soon as the session starts, before pstack.log is written", async () => {
	const exclude = join(dirs.repo, ".git", "info", "exclude");
	if (existsSync(exclude)) writeFileSync(exclude, "");
	const { start } = setup();
	await start();
	assert.match(readFileSync(exclude, "utf8"), /\.pi\/pstack\//);
});

test("submit_result only in staged subagents", () => {
	Object.assign(process.env, { PSTACK_STAGE: "code-review", PSTACK_RESULT: "review" });
	const staged = setup();
	assert.ok(staged.tools.has("submit_result"));
	assert.equal(staged.tools.get("submit_result").parameters.properties.verdict !== undefined, true);
	delete process.env.PSTACK_STAGE;
	delete process.env.PSTACK_RESULT;
	assert.ok(!setup().tools.has("submit_result"));
});

test("role spawn records the stage, sets env and builds the brief", async () => {
	const { start, tool, manager } = setup();
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	const text = await tool("task", { role: "spec-planner", description: "write spec", prompt: "The user wants a checkout flow." });
	assert.match(text, /Started subagent a1/);
	const options = manager.started[0];
	assert.equal(options.model, "anthropic/claude-opus-5");
	assert.equal(options.thinking, "high");
	assert.equal(options.readonly, false);
	assert.deepEqual(options.env, { PSTACK_ROLE: "spec-planner", PSTACK_STAGE: "spec", PSTACK_RESULT: "done", PSTACK_STORY: "" });
	assert.match(options.agentPrompt ?? "", /# Spec Planner/);
	assert.ok(options.prompt.includes(join(epicDir(dirs.repo, "2026-12-12-checkout-flow"), "spec.md")));
	assert.equal(options.sessionFile, join(dirs.repo, ".pi", "pstack", "sessions", "a1.jsonl"));
	assert.deepEqual(options.record, { kind: "role", epic: "2026-12-12-checkout-flow", story: undefined, stage: "spec" });
	const again = await tool("task", { role: "spec-planner", description: "write spec", prompt: "again" });
	assert.match(again, /already running/);
});

test("a finished run is recorded and the message names what is next", async () => {
	const { start, tool, manager, nextMessage } = setup();
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	await tool("task", { role: "spec-planner", description: "write spec", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", { summary: "A checkout flow." });
	const text = await message;
	assert.match(text, /spec-reviewer \(spec-review\)/);
	assert.equal(readState("2026-12-12-checkout-flow").phase, "spec-review");
});

test("auto mode auto-approves", async () => {
	const state = saveSmall({ stage: "tests" }, { phase: "awaiting-approval", approved: false });
	const { start, command, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("auto", "on");
	assert.match(await message, /[Aa]uto mode approved/);
	const saved = readState(state.slug);
	assert.equal(saved.approved, true);
	assert.equal(saved.phase, "running");
});

test("interrogator same-role double spawn refused", async () => {
	saveSmall({ stage: "interrogate", risky: true, worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const { start, tool } = setup();
	await start();
	const first = await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" });
	assert.match(first, /Started/);
	const second = await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" });
	assert.match(second, /interrogator-a/);
	assert.doesNotMatch(second, /Started/);
	const other = await tool("task", { role: "interrogator-b", story: "s1", description: "break it", prompt: "p" });
	assert.match(other, /Started/);
});

test("draft PR is marked ready instead of opening another", async () => {
	const url = "https://github.com/o/r/pull/4";
	const state = saveSmall({
		stage: "stuck",
		stuckAt: { loop: "thermo", stage: "thermo" },
		stuckReason: "the thermo loop used 3 of 3 rounds.",
		rounds: { thermo: 3 },
		prUrl: url,
		draft: true,
		worktree: dirs.wt,
		branch: "pstack/s1",
		base: "main",
		started: true,
	});
	const { start, command, calls, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("story", "s1 pass");
	await message;
	assert.equal(calls.prs.length, 0);
	assert.ok(calls.exec.some((c) => c.file === "gh" && c.args.join(" ") === `pr ready ${url}`));
	assert.ok(calls.exec.some((c) => c.file === "git" && c.args.join(" ") === "push --no-verify -u origin refs/heads/pstack/s1:refs/heads/pstack/s1"));
	assert.equal(readState(state.slug).stories.s1.stage, "done");
});

test("restart with testsPending re-runs tests", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await message;
	assert.deepEqual(calls.commands, [{ command: "npm test", cwd: dirs.wt, timeoutMs: 600_000 }]);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code-review");
	assert.equal(saved.testsPending, undefined);
	assert.deepEqual(saved.running, []);
});

test("run-check runs the step's command in the story worktree with the test timeout", async () => {
	const state = saveSmall({ stage: "lint", checkPending: true, worktree: dirs.wt, branch: "pstack/s1", started: true }, { steps: SMALL });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await message;
	assert.deepEqual(calls.commands, [{ command: "npm run lint", cwd: dirs.wt, timeoutMs: 600_000 }]);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "review");
	assert.equal(saved.checkPending, undefined);
});

test("a check that times out fails", async () => {
	const state = saveSmall({ stage: "lint", checkPending: true, worktree: dirs.wt, branch: "pstack/s1", started: true }, { steps: SMALL });
	const { start, nextMessage } = setup(ALL_MODELS, { code: 1, output: "partial", timedOut: true });
	const message = nextMessage();
	await start();
	const text = await message;
	assert.match(text, /timed out after 600 s/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.rounds.code, 1);
});

test("a check that leaves files behind fails, even with exit 0", async () => {
	const state = saveSmall({ stage: "lint", checkPending: true, worktree: dirs.wt, branch: "pstack/s1", started: true }, { steps: SMALL });
	const { start, calls, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec: gitState(" M src/a.ts\n?? lint-report.txt\n", "1\n") } });
	const message = nextMessage();
	await start();
	const text = await message;
	assert.equal(calls.commands.length, 1);
	assert.match(text, /The lint check failed .*left files behind.*src\/a\.ts, lint-report\.txt/s);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.rounds.code, 1);
});

test("a check command that would merge is refused, never run, and the story is stuck without a round", async () => {
	const steps = { ...SMALL, story: SMALL.story.map((st) => (st.id === "lint" ? { ...st, command: "gh pr merge 3" } : st)) };
	const state = saveSmall({ stage: "lint", checkPending: true, worktree: dirs.wt, branch: "pstack/s1", started: true }, { steps });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await message;
	assert.deepEqual(calls.commands, []);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "stuck");
	assert.match(saved.stuckReason ?? "", /refused: gh pr merge.*workflow\.json/);
	assert.equal(saved.rounds.code, undefined);
});

test("test command: configured, then reported, then detected", () => {
	const dir = (files: Record<string, string>) => {
		const d = mkdtempSync(join(dirs.home, "detect-"));
		for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), body);
		return d;
	};
	assert.equal(detectTestCommand(dir({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) })), "npm test");
	assert.equal(detectTestCommand(dir({ "package.json": JSON.stringify({ scripts: {} }) })), undefined);
	assert.equal(detectTestCommand(dir({ "pyproject.toml": "" })), "pytest");
	assert.equal(detectTestCommand(dir({ "pytest.ini": "" })), "pytest");
	assert.equal(detectTestCommand(dir({ "Cargo.toml": "" })), "cargo test");
	assert.equal(detectTestCommand(dir({ "go.mod": "" })), "go test ./...");
	assert.equal(detectTestCommand(dir({})), undefined);
	const npm = dir({ "package.json": JSON.stringify({ scripts: { test: "x" } }) });
	assert.equal(resolveTestCommand({ ...DEFAULT_WORKFLOW, testCommand: "make check" }, story({ testCommand: "pytest" }), npm), "make check");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({ testCommand: "pytest" }), npm), "pytest");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({}), npm), "npm test");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({}), undefined), undefined);
	// A container tree is not on the host: the main checkout's files say what it runs.
	assert.equal(detectTestCommand("/work/trees/s1-x-a1", npm), "npm test");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({}), "/work/trees/s1-x-a1", npm), "npm test");
	assert.equal(detectTestCommand("/work/trees/s1-x-a1"), undefined, "no main checkout named: nothing to read");
	assert.equal(detectTestCommand(dir({ "go.mod": "" }), npm), "go test ./...", "a host tree is read where it is");
});

test("a failed review reruns its proof, appends lessons and pastes the blockers", async () => {
	const state = saveSmall({ stage: "code-review", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool, manager, calls, nextMessage } = setup(ALL_MODELS, { code: 1, output: "1 failing", timedOut: false });
	await start();
	assert.match(await tool("task", { role: "code-reviewer", story: "s1", description: "review code", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", {
		verdict: "fail",
		findings: [{ title: "GET /version 500s", severity: "blocker", proven: true, command: "npm test", excerpt: "1 failing" }],
	});
	const text = await message;
	assert.deepEqual(calls.commands, [{ command: "npm test", cwd: dirs.wt, timeoutMs: 120_000 }]);
	assert.match(text, /GET \/version 500s \(`npm test` printed: 1 failing\)/);
	assert.match(text, /story s1: spawn code-writer \(code\)/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.rounds.code, 1);
	assert.match(readFileSync(join(dirs.repo, ".pi", "pstack", "lessons-learned.md"), "utf8"), /code-writer · GET \/version 500s/);
});

test("drop closes the PR and issue and removes the worktree and local branch", async () => {
	const url = "https://github.com/o/r/pull/4";
	const state = saveSmall({ stage: "code", prUrl: url, draft: true, issue: 12, worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	state.stories.s2 = story({ spec: { id: "s2", title: "Header", acceptance: [], dependsOn: ["s1"] }, wave: 2 });
	state.order = ["s1", "s2"];
	saveEpic(dirs.repo, state);
	const { start, command, calls, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("story", "s1 drop");
	await message;
	const ran = calls.exec.map((c) => `${c.file} ${c.args.join(" ")}`);
	assert.deepEqual(ran, [`gh pr close ${url}`, "gh issue close 12 --reason not planned", `git worktree remove --force ${dirs.wt}`, "git branch -D pstack/s1"]);
	const saved = readState(state.slug);
	assert.equal(saved.stories.s1.stage, "dropped");
	assert.equal(saved.stories.s2.stage, "blocked");
});

test("a test command that would merge is refused, never run, and the story is stuck without a round", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "gh pr merge 3 && npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	const text = await message;
	assert.deepEqual(calls.commands, []);
	assert.match(text, /refused/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "stuck");
	assert.match(saved.stuckReason ?? "", /refused: gh pr merge/);
	assert.equal(saved.rounds.code, undefined);
	assert.deepEqual(saved.stuckAt, { loop: "code", stage: "code", tests: true });
});

// ---- uncommitted author work (I3) ----

/** An exec fake: git status and rev-list answer as given, everything else succeeds quietly. */
const gitState = (status: string, ahead: string) => async (file: string, args: string[]) => {
	if (args[0] === "status") return { stdout: status, stderr: "" };
	if (args[0] === "rev-list") return { stdout: ahead, stderr: "" };
	return { stdout: "", stderr: "" };
};

test("a Code Writer that left changes uncommitted is sent back with the files, and its tests do not run", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool, manager, calls, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec: gitState(" M src/a.ts\n?? harness/fake.ts\n", "1\n") } });
	await start();
	assert.match(await tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", {});
	const text = await message;
	assert.deepEqual(calls.commands, []);
	assert.match(text, /commit your work, and delete build or test output or add it to \.gitignore: uncommitted changes in src\/a\.ts, harness\/fake\.ts/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.rounds.code, 1);
});

test("a Test Writer whose branch has no commits beyond its start is sent back", async () => {
	const state = saveSmall({ stage: "tests", worktree: dirs.wt, branch: "pstack/s1", base: "main", startSha: "abc123", started: true });
	const seen: string[] = [];
	const exec = async (file: string, args: string[]) => {
		seen.push(`${file} ${args.join(" ")}`);
		return gitState("", "0\n")(file, args);
	};
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec } });
	await start();
	await tool("task", { role: "test-writer", story: "s1", description: "tests", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", { command: "npm test" });
	assert.match(await message, /no commits beyond the story's start/);
	assert.ok(seen.includes("git rev-list --count abc123..HEAD"));
	assert.equal(readState(state.slug).stories.s1.stage, "tests");
});

test("the worktree's start commit is recorded when the story's worktree is made", async () => {
	const state = saveSmall({ stage: "code" });
	const answers: Record<string, string> = { "rev-parse HEAD": "f00d\n", "rev-parse --abbrev-ref HEAD": "main\n" };
	const exec = async (_file: string, args: string[]) => ({ stdout: answers[args.join(" ")] ?? "", stderr: "" });
	const { start, tool } = setup(ALL_MODELS, undefined, { deps: { exec } });
	await start();
	assert.match(await tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" }), /Started/);
	assert.equal(readState(state.slug).stories.s1.startSha, "f00d");
});

test("a dirty worktree is never pushed: the story stays at pr", async () => {
	const state = saveSmall({ stage: "pr", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const { start, calls, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec: gitState("?? proof.log\n", "2\n") } });
	const message = nextMessage();
	await start();
	const text = await message;
	assert.equal(calls.prs.length, 0);
	assert.match(text, /not pushed: uncommitted changes in proof\.log/);
	assert.equal(readState(state.slug).stories.s1.stage, "pr");
});

test("a pr step named other than pr opens its PR and the story is done", async () => {
	const steps = { ...SMALL, story: SMALL.story.map((st) => (st.kind === "pr" ? { ...st, id: "open-pr" } : st)) };
	const state = saveSmall({ stage: "open-pr", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	const text = await message;
	assert.equal(calls.prs.length, 1);
	assert.doesNotMatch(text, /did not record it/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "done");
	assert.equal(saved.prUrl, "https://github.com/o/r/pull/9");
});

test("a stuck story with no commits opens no draft PR", async () => {
	const state = saveSmall({ stage: "code-review", rounds: { code: 2 }, worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool, manager, calls, nextMessage } = setup(ALL_MODELS, { code: 1, output: "1 failing", timedOut: false }, { deps: { exec: gitState("", "0\n") } });
	await start();
	await tool("task", { role: "code-reviewer", story: "s1", description: "review", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", { verdict: "fail", findings: [{ title: "broken", severity: "blocker", proven: true, command: "npm test" }] });
	const text = await message;
	assert.equal(readState(state.slug).stories.s1.stage, "stuck");
	assert.equal(calls.prs.length, 0);
	assert.match(text, /no draft PR: no commits beyond main/);
});

// ---- a stacked base that is gone (M9) ----

/** Saves s1 done (its branch merged and deleted on the remote, say) and s2 stacked on it, at pr. */
function stacked(): EpicState {
	const state = saveSmall({ stage: "done", branch: "pstack/s1", base: "main", prUrl: "https://github.com/o/r/pull/8" });
	state.stories.s2 = story({ spec: { id: "s2", title: "Header", acceptance: [], dependsOn: ["s1"] }, stage: "pr", worktree: dirs.wt, branch: "pstack/s2", base: "pstack/s1", started: true });
	state.order = ["s1", "s2"];
	saveEpic(dirs.repo, state);
	return state;
}

/** An exec fake whose remote has (or lacks) the stacked base. ls-remote --exit-code exits 2 when the branch is gone. */
const remote = (hasBase: boolean, seen: string[]) => async (_file: string, args: string[]) => {
	seen.push(args.join(" "));
	if (args[0] === "rev-list") return { stdout: "1\n", stderr: "" };
	if (args[0] === "ls-remote") return hasBase ? { stdout: "abc\trefs/heads/pstack/s1\n", stderr: "" } : { stdout: "", stderr: "", error: Object.assign(new Error("exit 2"), { code: 2 }) };
	if (args[0] === "symbolic-ref") return { stdout: "origin/main\n", stderr: "" };
	return { stdout: "", stderr: "" };
};

test("a stacked story whose base branch is gone from the remote opens its PR against the default branch", async () => {
	const state = stacked();
	const seen: string[] = [];
	const { start, calls, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec: remote(false, seen) } });
	const message = nextMessage();
	await start();
	const text = await message;
	assert.ok(seen.includes("ls-remote --exit-code --heads origin pstack/s1"), seen.join("\n"));
	assert.equal(calls.prs.length, 1);
	assert.equal(calls.prs[0].base, "main");
	assert.match(text, /pstack\/s1 is gone from the remote/);
	assert.equal(readState(state.slug).stories.s2.base, "main");
});

test("a stacked story whose base branch is still there keeps it", async () => {
	stacked();
	const { start, calls, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec: remote(true, []) } });
	const message = nextMessage();
	await start();
	await message;
	assert.equal(calls.prs[0].base, "pstack/s1");
});

// ---- spawning by workflow step ----

const PKG = join(import.meta.dirname, "..");

/** Writes the repository's workflow.json with these step lists. */
function writeWorkflow(steps: Partial<Steps>): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ version: 2, ...steps }));
}

/** Writes a repository role file named `name`, a copy of the packaged `from`. */
function writeRole(name: string, from: string): void {
	const dir = join(dirs.repo, ".pi", "pstack", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), readFileSync(join(PKG, "agents", `${from}.md`), "utf8").replace(`name: ${from}`, `name: ${name}`));
}

/** One reviewer for the plan review and the code review. */
const ONE_REVIEWER: Steps = {
	project: [{ id: "approval", kind: "approval", sizes: ["small", "epic"] }],
	story: [
		{ id: "plan", kind: "plan", agent: "impl-planner", sizes: ["small", "epic"] },
		{ id: "plan-review", kind: "review", agent: "reviewer", onFail: "plan", sizes: ["small", "epic"] },
		{ id: "code", kind: "write", agent: "code-writer", tested: true },
		{ id: "review", kind: "review", agent: "reviewer", onFail: "code" },
		{ id: "proof", kind: "proof", agent: "runtime-prover", onFail: "code", sizes: ["small", "epic"] },
		{ id: "pr", kind: "pr" },
	],
};

test("one role in two steps runs the story's current step", async () => {
	writeWorkflow(ONE_REVIEWER);
	writeRole("reviewer", "code-reviewer");
	const state = saveSmall({ stage: "review", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps: ONE_REVIEWER });
	const { start, tool, manager } = setup();
	await start();
	assert.match(await tool("task", { role: "reviewer", story: "s1", description: "review", prompt: "p" }), /Started/);
	assert.equal(manager.started[0].env?.PSTACK_STAGE, "review");
	assert.equal(manager.started[0].env?.PSTACK_RESULT, "review");
	assert.deepEqual(readState(state.slug).stories.s1.running, ["a1"]);
});

test("a role in no step of the epic is refused", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const { start, tool, manager } = setup();
	await start();
	const text = await tool("task", { role: "comment-sicko", story: "s1", description: "x", prompt: "p" });
	assert.match(text, /^Role comment-sicko has no step in the workflow\. Step agents: spec-planner, spec-reviewer, .*code-writer/);
	assert.equal(manager.started.length, 0);
});

test("an issues step named tickets: the extension creates its issues, then the stories run", async () => {
	const steps: Steps = { ...DEFAULT_STEPS, project: DEFAULT_STEPS.project.map((s) => (s.kind === "issues" ? { ...s, id: "tickets" } : s)) };
	writeWorkflow({ project: steps.project });
	const state: EpicState = { ...startEpic("Shop", "epic", Date.UTC(2026, 11, 12), steps), phase: "tickets", approved: true };
	state.stories = { s1: story({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main" }) };
	state.order = ["s1"];
	saveEpic(dirs.repo, state);
	// gh issue create prints the issue's URL (#1 for the epic, #2 for s1); the issue read prints its id.
	const created = (args: string[]) => `https://github.com/o/r/issues/${args[3] === "Shop" ? 1 : 2}\n`;
	const exec = async (_file: string, args: string[]) => ({ stdout: args[1] === "create" ? created(args) : args[0] === "api" ? "7\n" : "", stderr: "" });
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, undefined, { deps: { exec } });
	await start();
	assert.match(await tool("task", { role: "issue-writer", description: "issues", prompt: "p" }), /Started/);
	assert.deepEqual(manager.started[0].env, { PSTACK_ROLE: "issue-writer", PSTACK_STAGE: "tickets", PSTACK_RESULT: "issues", PSTACK_STORY: "" });
	const message = nextMessage();
	manager.finish("a1", { epic: { title: "Shop", body: "b" }, stories: { s1: { title: "Story s1", body: "b" } } });
	await message;
	const saved = readState(state.slug);
	assert.equal(saved.phase, "running");
	assert.equal(saved.epicIssue, 1);
	assert.equal(saved.stories.s1.issue, 2);
	assert.match(await tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" }), /Started/);
	assert.equal(manager.started[1].env?.PSTACK_RESULT, "code");
});

test("a workflow naming a missing role refuses to start an epic", async () => {
	writeWorkflow({ story: DEFAULT_STEPS.story.map((s) => (s.id === "code" ? { ...s, agent: "ghost-writer" } : s)) });
	const { start, tool } = setup();
	await start();
	const text = await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	assert.match(text, /Refused/);
	assert.match(text, /code: agent ghost-writer has no role file/);
	assert.ok(!existsSync(epicDir(dirs.repo, "2026-12-12-checkout-flow")));
});

test("a workflow that does not load refuses to start an epic", async () => {
	const { start, tool } = setup();
	await start();
	writeWorkflow({ story: DEFAULT_STEPS.story.filter((s) => s.kind !== "pr") });
	const text = await tool("epic", { action: "start", name: "Checkout flow", size: "small" });
	assert.match(text, /exactly one pr step/);
	assert.ok(!existsSync(epicDir(dirs.repo, "2026-12-12-checkout-flow")));
});

test("submit_result uses the step's result kind", () => {
	Object.assign(process.env, { PSTACK_STAGE: "write-tests", PSTACK_RESULT: "tests" });
	const { tools } = setup();
	const properties = tools.get("submit_result").parameters.properties;
	assert.deepEqual(Object.keys(properties), ["command"]);
});

test("epic start refuses size epic without a split step", async () => {
	writeWorkflow(SMALL);
	const { start, tool } = setup();
	await start();
	const text = await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	assert.match(text, /This workflow has no split step, so it runs tiny and small changes only\./);
	assert.ok(!existsSync(epicDir(dirs.repo, "2026-12-12-checkout-flow")));
});

test("a curator edit cannot reach the workflow file", async () => {
	saveSmall({ stage: "done", prUrl: "https://github.com/o/r/pull/9" }, { phase: "curate" });
	const { start, tool, command, manager, nextMessage } = setup();
	await start();
	await command("auto", "on");
	assert.match(await tool("task", { role: "curator", description: "curate", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", { edits: [{ role: "workflow.json", content: "{}" }, { role: "../workflow", content: "{}" }] });
	const text = await message;
	assert.match(text, /"workflow\.json": unknown role/);
	assert.match(text, /"\.\.\/workflow": unknown role/);
	for (const dir of [join(dirs.home, ".pi", "agent", "pstack"), join(dirs.repo, ".pi", "pstack")]) {
		assert.ok(!existsSync(join(dir, "workflow.json")), dir);
		assert.ok(!existsSync(join(dir, "agents")), dir);
	}
});

test("/replan goes back to the workflow's spec or split step by id", async () => {
	const steps: Steps = { ...DEFAULT_STEPS, project: DEFAULT_STEPS.project.map((s) => (s.kind === "split" ? { ...s, id: "stories" } : s)) };
	writeWorkflow({ project: steps.project });
	const state: EpicState = { ...startEpic("Shop", "epic", Date.UTC(2026, 11, 12), steps), phase: "awaiting-approval" };
	saveEpic(dirs.repo, state);
	// Pi loads the extension in the session's folder, so the command's description reads that folder's workflow.
	const cwd = process.cwd();
	process.chdir(dirs.repo);
	let t: ReturnType<typeof setup>;
	try {
		t = setup();
	} finally {
		process.chdir(cwd);
	}
	const { start, command, calls, commands } = t;
	assert.match(commands.get("replan").description, /spec \| stories/);
	await start();
	await command("replan", "split");
	assert.match(calls.notes.at(-1) ?? "", /\/replan spec or \/replan stories/);
	await command("replan", "stories");
	assert.equal(readState(state.slug).phase, "stories");
});

// ---- the orchestrator's prompt ----

async function pstackSection(emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>, ctx: unknown): Promise<string> {
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	await emit("before_agent_start", event, ctx);
	return event.systemPromptOptions.sections.pstack;
}

test("every session and subagent is told today's date, which Pi does not say", async () => {
	let now = Date.UTC(2026, 11, 15, 23, 59);
	const deps = { now: () => now };
	const today = /^Today's date is 2026-12-15 \(UTC\)\./m;
	const main = setup(undefined, undefined, { deps });
	await main.start();
	assert.match(await pstackSection(main.emit, main.ctx), today);
	await main.command("orchestrator", "off");
	assert.match(await pstackSection(main.emit, main.ctx), today);
	now = Date.UTC(2026, 11, 16);
	assert.match(await pstackSection(main.emit, main.ctx), /^Today's date is 2026-12-16 \(UTC\)\./m, "a session that runs past midnight");
	now = Date.UTC(2026, 11, 15);
	const helper = { PSTACK_SUBAGENT_ID: "a1", PSTACK_DEPTH: "1", PSTACK_READONLY_HELPER: "1", PSTACK_HELPER_TYPE: "researcher" };
	Object.assign(process.env, helper);
	try {
		const researcher = setup(undefined, undefined, { deps });
		await researcher.start();
		assert.match(await pstackSection(researcher.emit, researcher.ctx), today);
	} finally {
		for (const name of Object.keys(helper)) delete process.env[name];
	}
});

test("orchestrator mode adds the workflow to the system prompt", async () => {
	writeWorkflow(SMALL);
	writeRole("planner", "impl-planner");
	writeRole("coder", "code-writer");
	writeRole("reviewer", "code-reviewer");
	const { start, emit, ctx, command } = setup();
	await start();
	const section = await pstackSection(emit, ctx);
	assert.match(section, /This repository's workflow/);
	assert.match(section, /lint — check — the extension — on fail: code — runs: npm run lint/);
	await command("orchestrator", "off");
	assert.doesNotMatch(await pstackSection(emit, ctx), /This repository's workflow/);
});

test("a broken workflow is reported in the prompt", async () => {
	const { start, emit, ctx } = setup();
	await start();
	writeWorkflow({ story: DEFAULT_STEPS.story.filter((s) => s.kind !== "pr") });
	const section = await pstackSection(emit, ctx);
	assert.match(section, /exactly one pr step/);
	assert.match(section, /Fix workflow\.json before starting an epic\./);
	assert.doesNotMatch(section, /This repository's workflow/);
});

test("an active epic's prompt lists the steps it started with, not the file's", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps: SMALL });
	writeWorkflow(ONE_REVIEWER);
	const { start, emit, ctx } = setup();
	await start();
	const section = await pstackSection(emit, ctx);
	assert.match(section, /lint — check — the extension — on fail: code — runs: npm run lint/);
	assert.doesNotMatch(section, /plan-review/);
	assert.match(section, /the active epic started with/);
	assert.doesNotMatch(section, /does not load/);
});

test("a broken workflow during an epic still lists the epic's steps and speaks of future epics", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps: SMALL });
	const { start, emit, ctx } = setup();
	await start();
	writeWorkflow({ story: DEFAULT_STEPS.story.filter((s) => s.kind !== "pr") });
	const section = await pstackSection(emit, ctx);
	assert.match(section, /lint — check — the extension — on fail: code — runs: npm run lint/);
	assert.match(section, /exactly one pr step/);
	assert.match(section, /Fix workflow\.json before starting another epic\./);
	assert.doesNotMatch(section, /before starting an epic/);
});

// ---- workflow.json edited mid-epic ----

test("a workflow.json that breaks a step rule mid-epic does not stop the active epic", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool } = setup();
	await start();
	writeWorkflow({ story: DEFAULT_STEPS.story.filter((s) => s.kind !== "pr") });
	assert.match(await tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" }), /Started/);
	const refused = await tool("epic", { action: "start", name: "Another", size: "small" });
	assert.match(refused, /Refused/);
});

/** Writes the repository's workflow.json: these settings, and a story list with no pr step, which breaks a step rule. */
function writeStepRuleBreak(settings: Record<string, unknown>): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	const story = DEFAULT_STEPS.story.filter((s) => s.kind !== "pr");
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ version: 2, ...settings, story }));
}

test("a restart with a workflow.json that breaks a step rule recovers the active epic with the file's test command", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	writeStepRuleBreak({ testCommand: "make check" });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await message;
	assert.deepEqual(calls.commands, [{ command: "make check", cwd: dirs.wt, timeoutMs: 600_000 }]);
	assert.ok(!calls.notes.some((n) => /pr step|paused/.test(n)), JSON.stringify(calls.notes));
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code-review");
	assert.equal(saved.testsPending, undefined);
});

test("a restart with a workflow.json that breaks a step rule takes the file's auto mode", async () => {
	const state = saveSmall({ stage: "tests", worktree: dirs.wt, branch: "pstack/s1", started: true }, { phase: "awaiting-approval", approved: false });
	writeStepRuleBreak({ autoMode: true });
	const { start, nextMessage } = setup();
	const message = nextMessage();
	await start();
	assert.match(await message, /Auto mode approved the plan/);
	const saved = readState(state.slug);
	assert.equal(saved.approved, true);
	assert.equal(saved.phase, "running");
});

test("a restart with a workflow.json that does not parse pauses the active epic and runs nothing", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), "{ not json");
	const { start, calls, messages } = setup();
	await start();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(calls.commands, []);
	assert.deepEqual(messages, []);
	assert.ok(calls.notes.some((n) => /invalid JSON/.test(n) && /The active epic is paused until workflow\.json loads/.test(n)), JSON.stringify(calls.notes));
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.testsPending, true);
	assert.equal(saved.stage, "code");
	assert.deepEqual(saved.running, []);
});

test("a restart paused on a workflow.json that does not parse resumes its recovery once the file loads", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), "{ not json");
	const { start, calls, tool, nextMessage } = setup();
	await start();
	assert.deepEqual(calls.commands, []);
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ version: 2 }));
	const message = nextMessage();
	await tool("epic", { action: "status" });
	assert.match(await message, /Resumed epic "Version endpoint"/);
	assert.deepEqual(calls.commands, [{ command: "npm test", cwd: dirs.wt, timeoutMs: 600_000 }]);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code-review");
	assert.equal(saved.testsPending, undefined);
});

test("a restart that was not paused does not run its recovery again on the next settings load", async () => {
	saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true });
	const { start, calls, tool, messages, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await tool("epic", { action: "status" });
	await message;
	await tool("epic", { action: "status" });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(calls.commands.length, 1);
	assert.equal(messages.filter((m) => /Resumed epic/.test(m)).length, 1);
});

test("a workflow.json that does not parse mid-epic pauses the active epic", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool, emit, ctx, manager } = setup();
	await start();
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), "{ not json");
	const text = await tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" });
	assert.match(text, /invalid JSON/);
	assert.match(text, /The active epic is paused until workflow\.json loads/);
	assert.equal(manager.started.length, 0);
	const section = await pstackSection(emit, ctx);
	assert.match(section, /The active epic is paused until workflow\.json loads/);
	assert.doesNotMatch(section, /before starting another epic/);
});

// ---- isolation: the session's sandbox and each epic's mode ----

const OK: CommandResult = { code: 0, output: "ok", timedOut: false };

type Dies = "run" | "worktree" | "export" | "seed";

/** A container sandbox that records what reaches it. Its engine stops answering at `dies`: lost from then on, as a ContainerSandbox. */
class FakeContainer implements Sandbox {
	readonly mode = "container";
	readonly calls: string[] = [];
	lost = false;
	/** What `git rev-list --count` and `git status --porcelain` answer in a worktree: its commits since it started, and its uncommitted edits. */
	commits = "1";
	porcelain = "";
	/** finishInPlace throws SandboxPaused, as a ContainerSandbox does when the engine stops answering while it makes the patch. */
	finishPaused = false;
	/** What keyProblem answers for every model: a provider with no API key. */
	keyless: string | undefined;
	/** The main checkout it mounts, and the host checkouts exports and in-place runs were given. */
	mainRoot = "/host/repo";
	readonly roots: string[] = [];
	constructor(
		private readonly dies?: Dies,
		/** removePaused: removeWorktree throws SandboxPaused with `lost` still false. seedError: seedEpic fails as a command does. */
		private readonly quirks: { removePaused?: boolean; seedError?: boolean } = {},
	) {}
	private check(at: Dies): void {
		if (this.lost || this.dies === at) {
			this.lost = true;
			throw new SandboxPaused("the docker engine stopped answering (docker exited 125: Cannot connect to the Docker daemon)");
		}
	}
	status(): string {
		return "isolated: docker";
	}
	keyProblem(): string | undefined {
		return this.keyless;
	}
	async runCommand(command: string, dir: string): Promise<CommandResult> {
		this.calls.push(`run ${command} in ${dir}`);
		this.check("run");
		return { code: 0, output: "ok", timedOut: false };
	}
	async git(args: string[]): Promise<ToolOutput> {
		this.calls.push(`git ${args.join(" ")}`);
		if (args[0] === "rev-list") return { stdout: `${this.commits}\n`, stderr: "" };
		if (args[0] === "status") return { stdout: this.porcelain, stderr: "" };
		// A full sha, as rev-parse HEAD prints.
		return { stdout: args[0] === "rev-parse" ? `${"c".repeat(40)}\n` : "", stderr: "" };
	}
	async createWorktree(_mainRoot: string, _label: string, id: string): Promise<Tree> {
		this.calls.push(`worktree ${id}`);
		this.check("worktree");
		return { branch: `pstack/s1-${id}`, dir: `/work/trees/s1-${id}` };
	}
	async removeWorktree(_mainRoot: string, tree: Tree): Promise<string | undefined> {
		this.calls.push(`remove ${tree.dir}`);
		if (this.lost || this.quirks.removePaused) throw new SandboxPaused("the docker engine stopped answering");
		return undefined;
	}
	async exportBranch(mainRoot: string, tree: Tree): Promise<void> {
		this.calls.push(`export ${tree.branch}`);
		this.roots.push(mainRoot);
		this.check("export");
	}
	async launchPi(): Promise<PiLaunch> {
		throw new Error("FakeManager launches nothing");
	}
	startOf(id: string): string | undefined {
		return id.startsWith("a") ? "e".repeat(40) : undefined;
	}
	checkoutOf(): string | undefined {
		return this.mainRoot;
	}
	async startInPlace(mainRoot: string, _cwd: string, id: string): Promise<string> {
		this.calls.push(`start in place ${id}`);
		this.roots.push(mainRoot);
		return `/work/runs/${id}`;
	}
	async finishInPlace(mainRoot: string, id: string): Promise<string[]> {
		this.calls.push(`finish in place ${id}`);
		this.roots.push(mainRoot);
		if (this.finishPaused) throw new SandboxPaused(`the docker engine stopped answering (gone). Run ${id}'s changes were not applied; they are in the volume at /work/runs/${id}.`);
		return [`Applied run ${id}'s changes to the checkout (1 file).`];
	}
	async stopRun(_runId: string, _pid: number | undefined, _exited?: () => boolean): Promise<void> {}
	/** Whether a saved session is in the volume. */
	sessions = false;
	sessionFile(_mainRoot: string, runId: string): string {
		return `/work/.pstack/sessions/${runId}.jsonl`;
	}
	async sessionExists(): Promise<boolean> {
		return this.sessions;
	}
	async removeSession(_mainRoot: string, runId: string): Promise<void> {
		this.calls.push(`remove session ${runId}`);
	}
	async removeRun(runId: string): Promise<void> {
		this.calls.push(`remove run ${runId}`);
	}
	async seedEpic(_mainRoot: string, slug: string): Promise<void> {
		this.calls.push(`seed ${slug}`);
		this.check("seed");
		if (this.quirks.seedError) throw new Error("cp -RPu failed in the container (exit 1)");
	}
	async syncEpic(): Promise<string[]> {
		return [];
	}
	toSandboxPath(hostPath: string): string {
		return hostPath;
	}
}

/** A host sandbox that records every command, git call and worktree that reaches it. */
const recordingPlain = (log: string[]) =>
	new PlainSandbox({
		runCommand: async (command) => (log.push(`run ${command}`), { code: 0, output: "", timedOut: false }),
		exec: async (_file, args) => (log.push(`git ${args.join(" ")}`), { stdout: "", stderr: "" }),
		createWorktree: async () => (log.push("worktree"), { branch: "pstack/x", dir: dirs.wt }),
	});

const NO_ENGINE = "not isolated: no container engine answered";
const PAUSED = `This epic runs in a container, and none is available now (${NO_ENGINE}). It is paused until the engine answers; type /isolation to check again.`;
const PLAIN_REFUSED = "requireIsolation is on in workflow.json and this epic started without isolation; start a new epic to run it in a container.";
const DOCKER = (sandbox: Sandbox): Chosen => ({ sandbox, status: "isolated: docker", engine: "docker" });
const CONTAINER_STORY = { worktree: "/work/trees/s1-a1", branch: "pstack/s1-a1", base: "main", started: true } as const;

test("a container epic pauses when the engine is gone and resumes when it answers", async () => {
	const state = saveSmall(
		{ stage: "code", testsPending: true, testCommand: "npm test", worktree: "/work/trees/s1-a1", branch: "pstack/s1-a1", base: "main", started: true },
		{ isolation: "container" },
	);
	const host: string[] = [];
	const container = new FakeContainer();
	const answers: Chosen[] = [
		{ sandbox: recordingPlain(host), status: NO_ENGINE },
		{ sandbox: container, status: "isolated: docker" },
	];
	const { start, tool, command, calls, manager, nextMessage } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => answers.shift() as Chosen } });
	await start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(calls.notes.some((note) => note.includes(PAUSED)), calls.notes.join("\n"));
	assert.equal(await tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), PAUSED);
	assert.equal(manager.started.length, 0);
	assert.deepEqual(calls.commands, [], "the tests due at the restart never ran on the host");
	assert.deepEqual(host, []);
	assert.equal(readState(state.slug).stories.s1.testsPending, true, "they wait for the container");

	const resumed = nextMessage();
	await command("isolation", "");
	assert.match(await resumed, /`npm test` passed/);
	assert.deepEqual(container.calls, ["run npm test in /work/trees/s1-a1"]);
	assert.match(await tool("task", { role: "code-reviewer", story: "s1", description: "review", prompt: "p" }), /Started subagent/);
	assert.equal(manager.started[0].sandbox, container);
	assert.deepEqual(calls.commands, []);
	assert.deepEqual(host, []);
});

test("requireIsolation refuses agents in plain mode", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	const refusal = `requireIsolation is on in workflow.json and agents are not isolated (${NO_ENGINE}).`;
	const noEngine = async (): Promise<Chosen> => ({ sandbox: recordingPlain([]), status: NO_ENGINE });
	const first = setup(ALL_MODELS, OK, { deps: { chooseSandbox: noEngine } });
	await first.start();
	assert.equal(await first.tool("epic", { action: "start", name: "Checkout flow", size: "small" }), `Refused: no epic was started. ${refusal}`);
	await first.emit("session_shutdown", { reason: "quit" }, first.ctx);

	// A plain epic is refused under requireIsolation, without a container and with one.
	saveSmall({ stage: "impl", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const second = setup(ALL_MODELS, OK, { deps: { chooseSandbox: noEngine } });
	await second.start();
	assert.equal(await second.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }), PLAIN_REFUSED);
	assert.equal(second.manager.started.length, 0);
	await second.emit("session_shutdown", { reason: "quit" }, second.ctx);

	const container = new FakeContainer();
	const third = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker", engine: "docker" }) } });
	await third.start();
	assert.equal(await third.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }), PLAIN_REFUSED);
	assert.equal(third.manager.started.length, 0);
	assert.deepEqual(container.calls, []);
});

test("under requireIsolation, the duck and own-session tasks wait out the check and are refused without a container", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	let answer!: (chosen: Chosen) => void;
	const first = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: () => new Promise((resolve) => (answer = resolve)) } });
	await first.start();
	const own = first.tool("task", { description: "look around", prompt: "list files" });
	const duck = first.tool("task", { role: "rubber-duck", description: "second opinion", prompt: "p" });
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(first.manager.started.length, 0, "nothing starts while isolation is checked");
	answer({ sandbox: recordingPlain([]), status: NO_ENGINE });
	const refusal = `requireIsolation is on in workflow.json and agents are not isolated (${NO_ENGINE}).`;
	assert.equal(await own, refusal);
	assert.equal(await duck, refusal);
	assert.equal(first.manager.started.length, 0);
	await first.emit("session_shutdown", { reason: "quit" }, first.ctx);

	const container = new FakeContainer();
	const second = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: () => new Promise((resolve) => (answer = resolve)) } });
	await second.start();
	const waiting = second.tool("task", { description: "look around", prompt: "list files" });
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(second.manager.started.length, 0);
	answer({ sandbox: container, status: "isolated: docker", engine: "docker" });
	assert.match(await waiting, /Started subagent/);
	assert.equal(second.manager.started[0].sandbox, container, "it waited for the container instead of starting on the host");
});

test("the epic's sandbox refuses every call while the epic cannot run, whatever the session's sandbox is", async () => {
	// A container epic whose work is in podman's volume, in a docker session: never the docker container.
	saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "podman" });
	const container = new FakeContainer();
	const first = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(container) } });
	await first.start();
	await new Promise((resolve) => setImmediate(resolve));
	const epicBox = (cores().get(dirs.repo)?.orchestrator as unknown as { sandbox(): Sandbox }).sandbox();
	assert.notEqual(epicBox, container);
	await assert.rejects(epicBox.runCommand("true", "/work", 1000), /this epic's work is in podman's volume/);
	assert.deepEqual(container.calls, []);
	await first.emit("session_shutdown", { reason: "quit" }, first.ctx);

	// A plain epic under requireIsolation: never the host.
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	saveSmall({ stage: "impl", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const commands: string[] = [];
	const host = recordingPlain(commands);
	const second = setup(ALL_MODELS, OK, { deps: { sandbox: host, chooseSandbox: async () => ({ sandbox: host, status: NO_ENGINE }) } });
	await second.start();
	await new Promise((resolve) => setImmediate(resolve));
	const plainBox = (cores().get(dirs.repo)?.orchestrator as unknown as { sandbox(): Sandbox }).sandbox();
	await assert.rejects(plainBox.runCommand("true", dirs.wt, 1000), /requireIsolation is on/);
	assert.deepEqual(commands, []);
});

test("a plain epic stays plain when an engine appears", async () => {
	const state = saveSmall({ stage: "impl", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const container = new FakeContainer();
	const { start, tool, manager } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker" }) } });
	await start();
	assert.match(await tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }), /Started subagent/);
	assert.equal(manager.started[0].sandbox?.mode, "plain");
	assert.deepEqual(container.calls, []);
	assert.equal(readState(state.slug).isolation, "plain");
});

test("a new epic started while isolation is checked waits for the check and takes its mode", async () => {
	// Under requireIsolation too: the start is not refused for the host it has while checking.
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	let answer!: (chosen: Chosen) => void;
	const container = new FakeContainer();
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: () => new Promise((resolve) => (answer = resolve)) } });
	await start();
	const started = tool("epic", { action: "start", name: "Checkout flow", size: "small" });
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.ok(!existsSync(join(epicDir(dirs.repo, "2026-12-12-checkout-flow"), "state.json")), "nothing is recorded during checking isolation...");
	answer(DOCKER(container));
	assert.match(await started, /Started epic/);
	const saved = readState("2026-12-12-checkout-flow");
	assert.equal(saved.isolation, "container");
	assert.equal(saved.engine, "docker");
});

test("a worktree removal the engine cuts short is reported, for a spawn that gave up and for a dropped story", async () => {
	// A spawn whose epic copy failed removes the tree it made; the removal throws SandboxPaused before the sandbox reads as lost.
	const exec = async (_file: string, args: string[]) => ({ stdout: args[0] === "symbolic-ref" ? "origin/main\n" : "", stderr: "" });
	saveSmall({ stage: "impl" }, { isolation: "container", engine: "docker" });
	let box = new FakeContainer(undefined, { seedError: true, removePaused: true });
	let w = setup(ALL_MODELS, OK, { deps: { exec, chooseSandbox: async () => DOCKER(box) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(
		await w.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }),
		"Could not copy the epic folder into the sandbox: cp -RPu failed in the container (exit 1)\nCould not remove worktree /work/trees/s1-a1: the docker engine stopped answering",
	);
	assert.equal(w.manager.started.length, 0);
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// A dropped story with the container still chosen: its PR and issue close on the host, the worktree removal is reported.
	freshDirs();
	const state = saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	box = new FakeContainer(undefined, { removePaused: true });
	w = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("story", "s1 drop");
	for (let i = 0; i < 50 && ![...w.calls.notes, ...w.messages].some((text) => text.includes("Could not remove worktree")); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	const shown = [...w.calls.notes, ...w.messages].join("\n");
	assert.ok(shown.includes("Could not remove worktree /work/trees/s1-a1: the docker engine stopped answering"), shown);
	assert.deepEqual(box.calls, ["remove /work/trees/s1-a1"]);
	assert.equal(readState(state.slug).stories.s1.stage, "dropped");
});

test("the duck and own-session tasks get the session's sandbox; a subagent's own tasks get a plain one it makes", async () => {
	const container = new FakeContainer();
	const main = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker" }) } });
	await main.start();
	await new Promise((resolve) => setImmediate(resolve));
	await main.tool("task", { description: "look around", prompt: "list files" });
	await main.tool("task", { role: "rubber-duck", description: "second opinion", prompt: "p" });
	assert.deepEqual(main.manager.started.map((o) => o.sandbox), [container, container]);
	await main.emit("session_shutdown", { reason: "quit" }, main.ctx);

	process.env.PSTACK_SUBAGENT_ID = "a1";
	process.env.PSTACK_IN_SANDBOX = "1";
	try {
		let asked = false;
		const sub = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ((asked = true), { sandbox: container, status: "isolated: docker" }) } });
		await sub.start();
		await sub.tool("task", { description: "look around", prompt: "list files" });
		assert.ok(sub.manager.started[0].sandbox instanceof PlainSandbox);
		assert.equal(asked, false, "only the main session chooses");
	} finally {
		delete process.env.PSTACK_SUBAGENT_ID;
		delete process.env.PSTACK_IN_SANDBOX;
	}
});

test("/isolation shows the engine, the lines that named it, skipped packages and a role file that names another engine", async () => {
	const pstackDir = join(dirs.home, ".pi", "agent", "pstack");
	mkdirSync(pstackDir, { recursive: true });
	const mentions = [
		{ engine: "docker", file: "/h/.claude/CLAUDE.md", line: 3, role: false, project: false },
		{ engine: "docker", file: "/h/.claude/rules/rtk.md", line: 9, role: false, project: false },
		{ engine: "podman", file: "/p/agents/runtime-prover.md", line: 12, role: true, project: false },
	];
	writeFileSync(join(pstackDir, "isolation.json"), JSON.stringify({ engine: "docker", enginePath: "/usr/bin/docker", version: "27.1.1", mentions, at: 1 }));
	const { start, command, calls } = setup(ALL_MODELS, OK, {
		deps: { chooseSandbox: async () => ({ sandbox: new FakeContainer(), status: "isolated: docker", skipped: ["../local-thing"] }) },
	});
	await start();
	await command("isolation", "");
	const shown = calls.notes.at(-1) as string;
	assert.match(shown, /^isolated: docker$/m);
	assert.match(shown, /^Engine: docker \(\/usr\/bin\/docker 27\.1\.1\), named in \/h\/\.claude\/CLAUDE\.md:3, \/h\/\.claude\/rules\/rtk\.md:9\.$/m);
	assert.match(shown, /^Packages left out of the agent image \(only npm: packages go in\): \.\.\/local-thing\.$/m);
	assert.match(shown, /^Your role files use podman \(\/p\/agents\/runtime-prover\.md:12\); agents will use docker\.$/m);
});

test("quit shuts down the session's container, and one still being chosen once it is ready", async () => {
	const pstackDir = join(dirs.home, ".pi", "agent", "pstack");
	const engineCalls: string[][] = [];
	const container = (name: string) =>
		new ContainerSandbox(
			{
				engine: "docker",
				enginePath: "docker",
				image: "pstack-agent:abc",
				name,
				repoHash: "0123456789ab",
				mainRoot: dirs.repo,
				outbox: join(pstackDir, "outbox", name),
				briefs: join(pstackDir, "briefs", name),
				readOnly: [],
				keys: {},
				outside: [],
			},
			async (_file, args) => (engineCalls.push(args), { code: 0, stdout: "" }),
		);
	const first = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ({ sandbox: container("pstack-one"), status: "isolated: docker" }) } });
	await first.start();
	await new Promise((resolve) => setImmediate(resolve));
	await first.emit("session_shutdown", { reason: "quit" }, first.ctx);
	assert.deepEqual(engineCalls, [["rm", "-f", "pstack-one"]]);

	// Quit waits for a choice under way (up to 30 s), then removes the container it started.
	let answer!: (chosen: Chosen) => void;
	const second = setup(ALL_MODELS, OK, { deps: { chooseSandbox: () => new Promise((resolve) => (answer = resolve)) } });
	await second.start();
	const quitting = second.emit("session_shutdown", { reason: "quit" }, second.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	answer({ sandbox: container("pstack-two"), status: "isolated: docker" });
	await quitting;
	assert.deepEqual(engineCalls.at(-1), ["rm", "-f", "pstack-two"], "removed before quit returned");
});

test("/isolation starts a fresh container and retires the old one without touching it; two at once make one choice", async () => {
	const pstackDir = join(dirs.home, ".pi", "agent", "pstack");
	const engineCalls: string[][] = [];
	const container = (name: string) =>
		new ContainerSandbox(
			{
				engine: "docker",
				enginePath: "docker",
				image: "pstack-agent:abc",
				name,
				repoHash: "0123456789ab",
				mainRoot: dirs.repo,
				outbox: join(pstackDir, "outbox", name),
				briefs: join(pstackDir, "briefs", name),
				readOnly: [],
				keys: { ANTHROPIC_API_KEY: "sk-ant-test" },
				outside: [],
			},
			async (_file, args) => (engineCalls.push(args), { code: 0, stdout: "" }),
		);
	const generations: number[] = [];
	let answer: ((chosen: Chosen) => void) | undefined;
	const chooser = async (o: { generation?: number }): Promise<Chosen> => {
		generations.push(o.generation as number);
		if (o.generation === 1) return DOCKER(container("pstack-x-1"));
		return new Promise((resolve) => (answer = resolve));
	};
	// The session's provider has an API key: a container takes no other.
	const { start, tool, command, calls, manager, emit, ctx } = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: chooser as never } });
	await start();
	await new Promise((resolve) => setImmediate(resolve));
	// A run is busy in the first container.
	await tool("task", { description: "look around", prompt: "list files" });
	const first = manager.started[0].sandbox as ContainerSandbox;

	const one = command("isolation", "");
	const two = command("isolation", "");
	for (let i = 0; i < 5 && !answer; i++) await new Promise((resolve) => setImmediate(resolve));
	answer?.(DOCKER(container("pstack-x-2")));
	await Promise.all([one, two]);
	assert.deepEqual(generations, [1, 2], "the second /isolation reported the check under way");
	assert.equal(calls.notes.filter((note) => /^isolated: docker$/m.test(note)).length, 2);
	assert.deepEqual(engineCalls, [], "the old container, with its run, is left alone");

	await tool("task", { description: "look again", prompt: "list files" });
	assert.notEqual(manager.started[1].sandbox, first, "new runs go to the fresh container");
	await emit("session_shutdown", { reason: "quit" }, ctx);
	assert.deepEqual(engineCalls.map((args) => args.join(" ")).sort(), ["rm -f pstack-x-1", "rm -f pstack-x-2"], "both go at quit");
});

test("the engine stopping mid-epic pauses it with no round recorded, and /isolation resumes it at the same step", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	const dying = new FakeContainer("run");
	const healthy = new FakeContainer();
	const answers = [DOCKER(dying), DOCKER(healthy)];
	const { start, tool, command, calls, nextMessage } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => answers.shift() as Chosen } });
	const paused = nextMessage();
	await start();
	assert.match(await paused, new RegExp(`Story s1: its tests did not run: ${PAUSED.replace(/[.()/]/g, "\\$&")}`));
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.testsPending, true, "still due");
	assert.deepEqual(saved.rounds, {}, "no round was used");
	assert.equal(await tool("task", { role: "code-writer", story: "s1", description: "write", prompt: "p" }), PAUSED);
	assert.deepEqual(calls.commands, [], "nothing fell back to the host");

	const resumed = nextMessage();
	await command("isolation", "");
	assert.match(await resumed, /`npm test` passed/);
	assert.deepEqual(healthy.calls, ["run npm test in /work/trees/s1-a1"]);
	assert.deepEqual(dying.calls, ["run npm test in /work/trees/s1-a1"]);
});

test("a review whose rerun loses the engine records nothing and downgrades no blocker", async () => {
	const state = saveSmall({ stage: "code-review", testCommand: "npm test", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	const dying = new FakeContainer("run");
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(dying) } });
	await start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(await tool("task", { role: "code-reviewer", story: "s1", description: "review", prompt: "p" }), /Started subagent/);
	const message = nextMessage();
	manager.finish("a1", { verdict: "fail", findings: [{ title: "broken", severity: "blocker", proven: true, command: "npm test" }] });
	const text = await message;
	assert.match(text, /was not recorded/);
	assert.ok(text.includes(PAUSED), text);
	assert.doesNotMatch(text, /downgraded|Proven blockers/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code-review", "the step is unchanged");
	assert.deepEqual(saved.rounds, {});
	assert.equal(saved.noResults, undefined, "it does not count toward the stuck limit");
	assert.deepEqual(saved.running ?? [], []);
});

test("a role on a provider with no API key in a container epic gives up once, with the key's reason, and counts no round", async () => {
	const keyless = "openai has no API key, and isolated agents need one: add an api_key for it in auth.json, or stop the container engine to run agents on the host";
	const state = saveSmall({ stage: "code", noResults: 1, ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	const container = new FakeContainer();
	container.keyless = keyless;
	const { start, tool, manager } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(container) } });
	await start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(await tool("task", { role: "code-writer", story: "s1", description: "write", prompt: "p" }), keyless);
	assert.equal(manager.started.length, 0, "nothing started, on the host or in the container");
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.noResults, 1, "the stuck count is unchanged");
	assert.deepEqual(saved.running ?? [], []);
	assert.equal(saved.stage, "code");
});

test("a container epic pauses when its work is in another engine's volume", async () => {
	const state = saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "podman" });
	const container = new FakeContainer();
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(container) } });
	await start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(
		await tool("task", { role: "code-writer", story: "s1", description: "write", prompt: "p" }),
		"This epic runs in a container, and none is available now (not isolated: this epic's work is in podman's volume). It is paused until the engine answers; type /isolation to check again.",
	);
	assert.deepEqual(container.calls, []);
	assert.equal(readState(state.slug).engine, "podman");
});

test("a lost engine stops worktree creation, the branch export, the push and the worktree removal", async () => {
	// makeWorktree: the engine goes while the tree is made.
	saveSmall({ stage: "impl" }, { isolation: "container", engine: "docker" });
	// The host knows the default branch, so only the sandbox can fail.
	const exec = async (_file: string, args: string[]) => ({ stdout: args[0] === "symbolic-ref" ? "origin/main\n" : "", stderr: "" });
	let box = new FakeContainer("worktree");
	let w = setup(ALL_MODELS, OK, { deps: { exec, chooseSandbox: async () => DOCKER(box) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(await w.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }), PAUSED);
	assert.equal(w.manager.started.length, 0);
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// seedEpic, then removeWorktree: the tree made for the spawn cannot be removed either.
	freshDirs();
	saveSmall({ stage: "impl" }, { isolation: "container", engine: "docker" });
	box = new FakeContainer("seed");
	w = setup(ALL_MODELS, OK, { deps: { exec, chooseSandbox: async () => DOCKER(box) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	const gaveUp = (await w.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" })) as string;
	assert.ok(gaveUp.startsWith(PAUSED), gaveUp);
	assert.ok(gaveUp.includes(`Could not remove worktree /work/trees/s1-a1: ${PAUSED}`), gaveUp);
	assert.equal(w.manager.started.length, 0);
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// exportBranch: an author's committed work cannot reach the host, so its result is not recorded.
	freshDirs();
	let state = saveSmall({ stage: "code", testCommand: "npm test", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	box = new FakeContainer("export");
	w = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.tool("task", { role: "code-writer", story: "s1", description: "write", prompt: "p" });
	let message = w.nextMessage();
	w.manager.finish("a1", { stage: "code" });
	let text = await message;
	assert.match(text, /was not recorded/);
	assert.equal(readState(state.slug).stories.s1.stage, "code");
	assert.notEqual(readState(state.slug).stories.s1.testsPending, true, "its tests are not due: the result was not counted");
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// openStoryPr: the push needs the branch out of the sandbox first.
	freshDirs();
	state = saveSmall({ stage: "pr", testCommand: "npm test", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	box = new FakeContainer("export");
	w = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box) } });
	message = w.nextMessage();
	await w.start();
	text = await message;
	assert.ok(text.includes(`Story s1: not pushed: ${PAUSED}`), text);
	assert.equal(w.calls.prs.length, 0);
	assert.equal(readState(state.slug).stories.s1.stage, "pr");
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// cleanupDropped: closing the PR works on the host; the worktree waits.
	freshDirs();
	state = saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	w = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ({ sandbox: recordingPlain([]), status: NO_ENGINE }) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("story", "s1 drop");
	for (let i = 0; i < 50 && !w.calls.notes.some((note) => note.includes("Could not remove worktree")) && w.messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
	const shown = [...w.calls.notes, ...w.messages].join("\n");
	assert.ok(shown.includes(`Could not remove worktree /work/trees/s1-a1: ${PAUSED}`), shown);
	assert.equal(readState(state.slug).stories.s1.stage, "dropped");
});

// ---- the main session's own tools while it orchestrates ----

const README = "hello from the checkout\n";

test("orchestrator-mode bash runs in the container", async () => {
	const box = fakeContainer({ mainRoot: dirs.repo, stream: () => ({ stdout: "ran in the container\n", code: 0 }) });
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	assert.match(await tool("bash", { command: "cat ~/.claude/.env" }), /ran in the container/);
	assert.equal(box.commands.length, 1);
	assert.equal(box.commands[0].dir, "/src");
	assert.deepEqual(box.commands[0].command, ["bash", "-c", "cat ~/.claude/.env"]);
	assert.ok(box.commands[0].runId, "through run-agent.sh");
});

test("read and ls map host paths under the checkout to /src", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	const box = fakeContainer({ mainRoot: dirs.repo, rg: () => ({ code: 0, stdout: "./README.md\n" }) });
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	assert.equal(await tool("read", { path: "README.md" }), README);
	assert.equal(await tool("read", { path: join(dirs.repo, "README.md") }), README);
	assert.match(await tool("ls", {}), /(^|\n)README\.md(\n|$)/);
	assert.equal(await tool("find", { pattern: "*.md" }), "README.md");
	assert.deepEqual(
		box.commands.map((c) => c.command.at(-1)),
		// read twice (test -r, base64), ls (its limit last), find (test -e, rg).
		["/src/README.md", "/src/README.md", "/src/README.md", "/src/README.md", "500", "/src", "."],
	);
});

test("a path outside the checkout is refused", async () => {
	writeFileSync(join(dirs.home, "outside.txt"), "a host file\n");
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	const env = join(homedir(), ".claude", ".env");
	await assert.rejects(tool("read", { path: "~/.claude/.env" }), { message: `${env} is outside the sandbox` });
	await assert.rejects(tool("grep", { pattern: "TOKEN", path: "~/.claude/.env" }), { message: `${env} is outside the sandbox` });
	await assert.rejects(tool("ls", { path: "~/.claude" }), { message: `${join(homedir(), ".claude")} is outside the sandbox` });
	await assert.rejects(tool("read", { path: join(dirs.home, "outside.txt") }), { message: `${join(dirs.home, "outside.txt")} is outside the sandbox` });
	await assert.rejects(tool("read", { path: "../outside.txt" }), /is outside the sandbox/);
	// A file URL, a UNC share and a backslashed drive path are read as Pi reads them, so none slips past as a checkout file.
	const outside = join(dirs.home, "outside.txt");
	const spelled: [string, string][] = [[pathToFileURL(outside).href, outside]];
	if (process.platform === "win32") spelled.push(["\\\\server\\share\\x", "\\\\server\\share\\x"], [outside.replaceAll("/", "\\"), outside]);
	for (const [given, resolved] of spelled) {
		await assert.rejects(tool("read", { path: given }), { message: `${resolved} is outside the sandbox` }, given);
		await assert.rejects(tool("grep", { pattern: "host", path: given }), { message: `${resolved} is outside the sandbox` }, given);
		await assert.rejects(tool("ls", { path: given }), { message: `${resolved} is outside the sandbox` }, given);
		await assert.rejects(tool("find", { pattern: "*", path: given }), { message: `${resolved} is outside the sandbox` }, given);
	}
	assert.deepEqual(box.calls, []);
});

test("with orchestrator mode off the tools stay local", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	writeFileSync(join(dirs.home, "outside.txt"), "a host file\n");
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool, command } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	await command("orchestrator", "off");
	assert.equal(await tool("read", { path: "README.md" }), README);
	assert.equal(await tool("read", { path: join(dirs.home, "outside.txt") }), "a host file\n");
	assert.match(await tool("ls", {}), /README\.md/);
	assert.deepEqual(box.calls, [], "the container was never asked");
});

test("a paused container epic refuses the tools with its pause text, never the host, until /isolation finds a container", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	const box = fakeContainer({ mainRoot: dirs.repo, stream: () => ({ stdout: "in the container\n", code: 0 }) });
	const answers: Chosen[] = [{ sandbox: recordingPlain([]), status: NO_ENGINE }, DOCKER(box.sandbox)];
	const { start, tool, command } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => answers.shift() as Chosen } });
	await start();
	for (const [name, params] of [
		["read", { path: "README.md" }],
		["ls", {}],
		["grep", { pattern: "hello" }],
		["find", { pattern: "*" }],
		["bash", { command: "cat README.md" }],
	] as const) {
		await assert.rejects(tool(name, params), { message: PAUSED }, name);
	}
	// Each call asks again: once /isolation finds a container, the same tools run in it.
	await command("isolation", "");
	assert.equal(await tool("read", { path: "README.md" }), README);
	assert.match(await tool("bash", { command: "cat README.md" }), /in the container/);
	assert.ok(box.commands.length > 0);
});

test("under requireIsolation with no container, the tools refuse with its text", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => ({ sandbox: recordingPlain([]), status: NO_ENGINE }) } });
	await start();
	const refusal = `requireIsolation is on in workflow.json and agents are not isolated (${NO_ENGINE}).`;
	await assert.rejects(tool("read", { path: "README.md" }), { message: refusal });
	await assert.rejects(tool("bash", { command: "ls" }), { message: refusal });
});

test("an engine lost mid-call is the tool's error, and a container epic's next call is refused", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	let alive = true;
	const box = fakeContainer({ mainRoot: dirs.repo, alive: () => alive });
	const { start, tool } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	assert.equal(await tool("read", { path: "README.md" }), README);
	alive = false;
	await assert.rejects(tool("read", { path: "README.md" }), (error: Error) => /^the docker engine stopped answering \(error during connect/.test(error.message));
	await assert.rejects(tool("read", { path: "README.md" }), { message: PAUSED }, "never the host");
});

test("in an isolated session powershell is refused for bash, and edit and write are not available", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"orchestratorAllowTools":["powershell","edit","write"]}');
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool, emit, ctx, command } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	await assert.rejects(tool("powershell", { command: "Get-Content README.md" }), { message: "use bash: in an isolated session the shell runs in a Linux container" });
	for (const toolName of ["edit", "write"]) {
		const call = { type: "tool_call", toolName, toolCallId: "t1", input: { path: "README.md" } };
		assert.deepEqual(await emit("tool_call", call, ctx), { block: true, reason: `${toolName} is not available in an isolated session` });
	}
	await command("orchestrator", "off");
	assert.equal(await emit("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "t2", input: { path: "README.md" } }, ctx), undefined);
	assert.deepEqual(box.calls, []);
});

/** workflow.json for these tests: edit and write allowed in orchestrator mode, so only isolation can refuse them. */
function allowWriters(extra: Record<string, unknown> = {}): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ orchestratorAllowTools: ["edit", "write"], ...extra }));
}

test("a plain epic keeps the orchestrator's tools on the host, even with a session container", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	allowWriters();
	saveSmall({ stage: "impl", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool, emit, ctx } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	assert.equal(await tool("read", { path: "README.md" }), README);
	assert.match(await tool("bash", { command: "echo on-the-host" }), /on-the-host/);
	assert.equal(await emit("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "t1", input: { path: "README.md" } }, ctx), undefined);
	assert.deepEqual(box.calls, [], "the container was never asked");
});

test("a plain epic under requireIsolation refuses the tools, even with a session container", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	allowWriters({ requireIsolation: true });
	saveSmall({ stage: "impl", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool, emit, ctx } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	await assert.rejects(tool("read", { path: "README.md" }), { message: PLAIN_REFUSED });
	await assert.rejects(tool("bash", { command: "ls" }), { message: PLAIN_REFUSED });
	assert.deepEqual(await emit("tool_call", { type: "tool_call", toolName: "write", toolCallId: "t1", input: { path: "x" } }, ctx), {
		block: true,
		reason: "write is not available in an isolated session",
	});
	assert.deepEqual(box.calls, []);
});

test("a core made before a /reload, which cannot say where its tools run, refuses them in orchestrator mode", async () => {
	writeFileSync(join(dirs.repo, "README.md"), README);
	allowWriters();
	const box = fakeContainer({ mainRoot: dirs.repo });
	const { start, tool, emit, ctx, command } = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await start();
	const orchestrator = cores().get(dirs.repo)?.orchestrator as unknown as Record<string, unknown>;
	orchestrator.toolSandbox = undefined;
	await assert.rejects(tool("read", { path: "README.md" }), /older pstack/);
	await assert.rejects(tool("ls", {}), /older pstack/);
	assert.deepEqual(await emit("tool_call", { type: "tool_call", toolName: "edit", toolCallId: "t1", input: { path: "x" } }, ctx), {
		block: true,
		reason: "edit is not available in an isolated session",
	});
	await command("orchestrator", "off");
	assert.equal(await tool("read", { path: "README.md" }), README, "orchestrator mode off keeps the host's tools");
	assert.deepEqual(box.calls, []);
});

// ---- own-session runs in an isolated session ----

test("a worktree run's branch is exported to the host when it finishes", async () => {
	const container = new FakeContainer();
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "fix it", prompt: "p", worktree: true }), /^Started subagent a1 .* in worktree \/work\/trees\/s1-a1 on branch pstack\/s1-a1\./);
	let report = w.nextMessage();
	w.manager.finish("a1", undefined);
	let text = await report;
	assert.ok(text.endsWith("Branch pstack/s1-a1 is in the host repo."), text);
	assert.deepEqual(container.calls, ["worktree a1", "git rev-parse HEAD", `git rev-list --count ${"c".repeat(40)}..HEAD`, "export pstack/s1-a1"]);

	// A stopped run's branch comes out too.
	await w.tool("task", { description: "fix more", prompt: "p", worktree: true });
	report = w.nextMessage();
	w.manager.stop("a2");
	assert.ok((await report).endsWith("Branch pstack/s1-a2 is in the host repo."));

	// A run that made no commits has nothing to export, which is no failure; uncommitted edits are said to stay in its tree.
	container.commits = "0";
	await w.tool("task", { description: "look", prompt: "p", worktree: true });
	report = w.nextMessage();
	w.manager.finish("a3", undefined);
	assert.ok((await report).endsWith("Branch pstack/s1-a3 made no commits, so there is nothing to bring to the host repo."));
	container.porcelain = " M a.txt\n";
	await w.tool("task", { description: "edit", prompt: "p", worktree: true });
	report = w.nextMessage();
	w.manager.finish("a4", undefined);
	text = await report;
	assert.ok(text.endsWith("Branch pstack/s1-a4 made no commits, so there is nothing to bring to the host repo. Its uncommitted edits stay in the container's volume at /work/trees/s1-a4."), text);
	assert.doesNotMatch(text, /Could not/);
	assert.ok(!container.calls.includes("export pstack/s1-a3") && !container.calls.includes("export pstack/s1-a4"));
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// An export the engine cuts short is reported, with where the branch is. The next Pi's ids go on past the recorded runs.
	const dying = new FakeContainer("export");
	const d = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(dying) } });
	await d.start();
	await new Promise((resolve) => setImmediate(resolve));
	await d.command("orchestrator", "off");
	await d.tool("task", { description: "fix it", prompt: "p", worktree: true });
	report = d.nextMessage();
	d.manager.finish("a5", undefined);
	text = await report;
	assert.ok(
		text.endsWith("the docker engine stopped answering (docker exited 125: Cannot connect to the Docker daemon). Branch pstack/s1-a5 was not brought to the host repo; it is in the container's volume at /work/trees/s1-a5."),
		text,
	);
});

test("a session in a linked worktree hands its checkout to the sandbox choice, with the main checkout as the repo", async () => {
	git(dirs.repo, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "--allow-empty", "-m", "init");
	const linked = join(dirs.wt, "feature");
	git(dirs.repo, "worktree", "add", "-q", "-b", "feature", linked);
	const asked: { mainRoot: string; sessionRoot?: string }[] = [];
	const w = setup(ALL_MODELS, OK, { deps: { chooseSandbox: async (o) => (asked.push({ mainRoot: o.mainRoot, sessionRoot: o.sessionRoot }), DOCKER(new FakeContainer())) } });
	w.ctx.cwd = join(linked);
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(asked.length, 1);
	assert.equal(realpathSync(asked[0].mainRoot), realpathSync(dirs.repo));
	assert.equal(realpathSync(asked[0].sessionRoot as string), realpathSync(linked));
});

test("an own-session run's work goes to the container's main checkout, whatever cwd the model names", async () => {
	const container = new FakeContainer();
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "fix it", prompt: "p", worktree: true, cwd: dirs.home });
	let report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith("Branch pstack/s1-a1 is in the host repo."));
	await w.tool("task", { description: "edit it", prompt: "p", cwd: dirs.home });
	report = w.nextMessage();
	w.manager.finish("a2", undefined);
	await report;
	assert.deepEqual(container.roots, ["/host/repo", "/host/repo", "/host/repo"], "the export, the in-place start and its finish");
});

test("the main session's own runs save their sessions and carry what their record needs; a subagent's own tasks do not", async () => {
	const plain = setup();
	await plain.start();
	await plain.tool("task", { description: "look around", prompt: "list files" });
	assert.equal(plain.manager.started[0].sessionFile, join(dirs.repo, ".pi", "pstack", "sessions", "a1.jsonl"));
	assert.deepEqual(plain.manager.started[0].record, { kind: "own", origin: "test-session" });
	await plain.emit("session_shutdown", { reason: "quit" }, plain.ctx);

	const container = new FakeContainer();
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "edit it", prompt: "p" });
	const [options] = w.manager.started;
	const key = options.cwd.slice("/work/runs/".length);
	// a1 is the first session's recorded run, so this Pi starts at a2.
	assert.equal(options.sessionFile, "/work/.pstack/sessions/a2.jsonl");
	assert.deepEqual(options.record, { kind: "own", origin: "test-session", sandboxRunId: key, sandboxStart: "e".repeat(40), checkout: "/host/repo" });
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_DEPTH: "1" });
	try {
		const sub = setup();
		await sub.start();
		// A subagent's task waits for its report.
		const reported = sub.tool("task", { description: "look around", prompt: "list files" });
		await new Promise((resolve) => setImmediate(resolve));
		sub.manager.finish("a1", undefined);
		await reported;
		assert.equal(sub.manager.started[0].sessionFile, undefined, "--no-session");
		assert.equal(sub.manager.started[0].record, undefined);
	} finally {
		delete process.env.PSTACK_SUBAGENT_ID;
		delete process.env.PSTACK_DEPTH;
	}
});

test("an in-place run starts in the container and its changes come back when it ends or stops", async () => {
	const container = new FakeContainer();
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "edit it", prompt: "p" }), /^Started subagent a1 /);
	const key = w.manager.started[0].cwd.slice("/work/runs/".length);
	assert.match(key, /^a1-[0-9a-f]{8}$/, "a run id of its own in the volume, which outlives the session's ids");
	assert.equal(w.manager.get("a1")?.sandboxRunId, key, "the run record names it, for a later finish");
	let report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith(`Applied run ${key}'s changes to the checkout (1 file).`));
	assert.deepEqual(container.calls, [`start in place ${key}`, `finish in place ${key}`]);

	await w.tool("task", { description: "edit more", prompt: "p" });
	report = w.nextMessage();
	w.manager.stop("a2");
	assert.match(await report, /Applied run a2-[0-9a-f]{8}'s changes to the checkout \(1 file\)\.$/);

	// The engine stops answering while the patch is made: the report gives the pause text, and nothing was applied.
	container.finishPaused = true;
	await w.tool("task", { description: "edit again", prompt: "p" });
	report = w.nextMessage();
	w.manager.finish("a3", undefined);
	const text = await report;
	assert.match(text, /the docker engine stopped answering \(gone\)\. Run a3-[0-9a-f]{8}'s changes were not applied; they are in the volume at \/work\/runs\/a3-[0-9a-f]{8}\.$/);
	assert.doesNotMatch(text, /Applied/);
});

/** A FakeContainer whose nth launch runs the nth node script, and whose stopRun kills the process. */
class LaunchingContainer extends FakeContainer {
	launches = 0;
	constructor(private readonly scripts: string[]) {
		super();
	}
	/** What each launch was given: its agent prompt, and its Pi arguments. */
	readonly given: { agentPrompt?: string; args: string[] }[] = [];
	override async launchPi(_runId?: string, files: Record<string, string> = {}, _cwd?: string, _env?: NodeJS.ProcessEnv, args?: (paths: Record<string, string>) => string[]): Promise<PiLaunch> {
		this.given.push({ agentPrompt: files["agent.md"], args: args?.({ "agent.md": "/briefs/agent.md", "task.md": "/briefs/task.md" }) ?? [] });
		const source = this.scripts[this.launches++];
		this.calls.push(`launch ${this.launches}`);
		if (source === undefined) throw new Error(`no script for launch ${this.launches}`);
		return { command: process.execPath, args: ["-e", source], cwd: ".", env: process.env, cleanup: () => {} };
	}
	override async stopRun(_runId: string, pid: number | undefined, exited?: () => boolean): Promise<void> {
		this.calls.push("stop");
		if (pid !== undefined && !exited?.()) process.kill(pid);
	}
}

test("a refresh stop of a container run does not call finishInPlace; its real end calls it once", async () => {
	const turn = [
		{ type: "tool_execution_start", toolName: "read", toolCallId: "t1", args: { path: "f.ts" } },
		{ type: "tool_execution_end", toolCallId: "t1", result: { content: [] } },
		{ type: "turn_end", message: { role: "assistant" }, toolResults: [{ role: "toolResult", toolCallId: "t1" }] },
	];
	const last = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "edited f.ts" }], stopReason: "stop" } };
	const print = (events: object[]) => `process.stdout.write(${JSON.stringify(events.map((e) => `${JSON.stringify(e)}\n`).join(""))});`;
	const container = new LaunchingContainer([`${print(turn)} setInterval(() => {}, 1000);`, print([last])]);
	const manager = new SubagentManager(() => {});
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "edit it", prompt: "p" }), /^Started subagent a1 /);
	const key = manager.get("a1")?.sandboxRunId as string;
	const report = w.nextMessage();
	assert.equal(manager.refreshAll("Your skills, agent instructions or project context were updated. Carry on from where you were."), 1);
	const text = await report;
	assert.ok(text.endsWith(`Applied run ${key}'s changes to the checkout (1 file).`), text);
	assert.deepEqual(container.calls, [`start in place ${key}`, "launch 1", "stop", "launch 2", `finish in place ${key}`], "brought back once, at the real end");
	assert.equal(manager.get("a1")?.status, "done");
});

test("a read-only helper runs at /src", async () => {
	mkdirSync(join(dirs.repo, "pkg"));
	const box = fakeContainer({ mainRoot: dirs.repo });
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	// In orchestrator mode a task without role is a read-only helper.
	assert.match(await w.tool("task", { description: "look around", prompt: "p" }), /Started subagent/);
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "look in pkg", prompt: "p", readonly: true, cwd: "pkg" }), /Started subagent/);
	assert.deepEqual(w.manager.started.map((o) => [o.cwd, o.worktree]), [["/src", undefined], ["/src/pkg", undefined]]);
	assert.deepEqual(box.commands, [], "no tree was made and nothing ran in the container");
	assert.equal(await w.tool("task", { description: "look outside", prompt: "p", readonly: true, cwd: dirs.home }), `Could not start the task in the container: ${dirs.home} is outside the sandbox`);
});

test("in a container session the duck and own tasks on a provider with no API key are refused, never run on the host", async () => {
	const box = fakeContainer({ mainRoot: dirs.repo });
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(box.sandbox) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	const refusal = "openai has no API key, and isolated agents need one: add an api_key for it in auth.json, or stop the container engine to run agents on the host";
	// The session runs on anthropic, so the duck is from the other family.
	assert.equal(await w.tool("task", { role: "rubber-duck", description: "second opinion", prompt: "p" }), refusal);
	assert.equal(await w.tool("task", { description: "look around", prompt: "p", model: "openai/gpt-6-sol" }), refusal);
	await w.command("orchestrator", "off");
	assert.equal(await w.tool("task", { description: "edit it", prompt: "p", model: "openai/gpt-6-sol", worktree: true }), refusal);
	assert.equal(w.manager.started.length, 0);
	assert.deepEqual(box.commands, []);
});

// ---- after a restart: cut-off container runs ----

const GONE = { instance: "gone", pid: 2_000_000_000 };
const RUN_KEY = "a3-0123abcd";
const runsFile = (): string => join(dirs.repo, ".pi", "pstack", "runs.json");
const records = (): { id: string; state: string; bringBackPending?: true }[] => (existsSync(runsFile()) ? JSON.parse(readFileSync(runsFile(), "utf8")) : []);

/** An own in-place run in the container, cut off when its Pi stopped. */
function cutOffContainerRun(over: Record<string, unknown> = {}): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	const run = {
		id: "a3",
		kind: "own",
		label: "edit it",
		agent: "general",
		readonly: false,
		readonlyHelper: false,
		background: true,
		cwd: `/work/runs/${RUN_KEY}`,
		sessionFile: "/work/.pstack/sessions/a3.jsonl",
		owner: GONE,
		state: "running",
		startedAt: Date.now() - 3_600_000,
		lastActivity: Date.now() - 3_600_000,
		origin: "test-session",
		sandboxRunId: RUN_KEY,
		sandboxStart: "e".repeat(40),
		checkout: dirs.repo,
		...over,
	};
	writeFileSync(runsFile(), JSON.stringify([run]));
}

/** A container session over FakeContainer mounting this test's repository, answering each offer with `answers` in turn. */
async function containerSession(container: FakeContainer, answers: (string | undefined)[]) {
	container.mainRoot = dirs.repo;
	const asked: string[] = [];
	const w = setup(ALL_MODELS, OK, {
		model: "anthropic/claude-opus-5",
		deps: { chooseSandbox: async () => DOCKER(container) },
		ui: { select: async (title: string) => (asked.push(title), answers.shift()) },
	});
	await w.start();
	await [...cores().values()].find((c) => c.manager === w.manager)?.resuming;
	return { ...w, asked };
}

test("dismissing a cut-off own container run brings its work back first", async () => {
	cutOffContainerRun();
	const container = new FakeContainer();
	const w = await containerSession(container, ["Dismiss"]);
	assert.deepEqual(container.calls, [`finish in place ${RUN_KEY}`]);
	assert.ok(w.calls.notes.includes(`Applied run ${RUN_KEY}'s changes to the checkout (1 file).`), w.calls.notes.join("\n"));
	assert.equal(records()[0].state, "dismissed");
	assert.equal(w.manager.started.length, 0);
});

test("a failed bring-back still dismisses the run, says its work stays in the volume, and keeps it to be tried again", async () => {
	cutOffContainerRun();
	const container = new FakeContainer();
	container.finishPaused = true;
	const w = await containerSession(container, ["Dismiss"]);
	assert.deepEqual(container.calls, [`finish in place ${RUN_KEY}`]);
	assert.ok(w.calls.notes.some((n) => n.includes(`Its work stays in the container's volume at /work/runs/${RUN_KEY}, and pstack tries again`)), w.calls.notes.join("\n"));
	assert.equal(records()[0].state, "dismissed");
	assert.equal(records()[0].bringBackPending, true);
});

test("continuing an own container run works in its own tree from its recorded start, and brings its work back when it ends", async () => {
	cutOffContainerRun();
	const container = new FakeContainer();
	container.sessions = true;
	const w = await containerSession(container, ["Continue"]);
	assert.equal(w.manager.started.length, 1);
	const [options] = w.manager.started;
	assert.equal(options.cwd, `/work/runs/${RUN_KEY}`);
	assert.equal(options.sessionFile, "/work/.pstack/sessions/a3.jsonl");
	assert.equal(options.record?.sandboxRunId, RUN_KEY);
	assert.equal(options.record?.origin, "test-session");
	assert.ok(!container.calls.some((c) => c.startsWith("start in place")), "never startInPlace");
	const report = w.nextMessage();
	w.manager.finish("a3", undefined);
	assert.ok((await report).endsWith(`Applied run ${RUN_KEY}'s changes to the checkout (1 file).`));
});

test("a recorded checkout that is not a worktree of this repo is refused on continue and not brought back on dismiss", async () => {
	cutOffContainerRun({ checkout: join(dirs.home, "elsewhere") });
	const container = new FakeContainer();
	container.sessions = true;
	const w = await containerSession(container, ["Continue", "Dismiss"]);
	assert.equal(w.asked[1], "Cannot continue a3: its recorded checkout is not a worktree of this repo.");
	assert.equal(w.manager.started.length, 0);
	assert.ok(!container.calls.some((c) => c.includes("in place")), "nothing started or applied in place");
	assert.ok(w.calls.notes.some((n) => n.includes("its recorded checkout is not a worktree of this repo") && n.includes(`/work/runs/${RUN_KEY}`)), w.calls.notes.join("\n"));
	assert.equal(records()[0].state, "dismissed");
});

test("a run recorded on the host is not continued in a container session", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack", "sessions"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "sessions", "a3.jsonl"), "{}\n");
	cutOffContainerRun({ cwd: dirs.repo, sessionFile: join(dirs.repo, ".pi", "pstack", "sessions", "a3.jsonl"), sandboxRunId: undefined, sandboxStart: undefined, checkout: undefined });
	const container = new FakeContainer();
	const w = await containerSession(container, ["Continue", undefined]);
	assert.equal(w.asked[1], "Cannot continue a3: it ran on the host, and this session runs agents in a container.");
	assert.equal(w.manager.started.length, 0);
});

test("pruning a container run removes its /work/runs folder", async () => {
	cutOffContainerRun({ state: "finished", endedAt: Date.now() - 8 * 24 * 3_600_000 });
	const container = new FakeContainer();
	const w = await containerSession(container, []);
	assert.deepEqual(container.calls, ["remove session a3", `remove run ${RUN_KEY}`]);
	assert.deepEqual(records(), []);
	const refs = w.calls.exec.filter((c) => c.args[0] === "update-ref").map((c) => c.args.join(" "));
	assert.deepEqual(refs, [`update-ref -d refs/pstack/runs/${RUN_KEY}`, `update-ref -d refs/pstack/unapplied/${RUN_KEY}`]);
});

test("a continued own worktree run in a container brings its whole branch back, with no start from the Pi that stopped", async () => {
	cutOffContainerRun({ cwd: "/work/trees/s1-a3", worktree: "/work/trees/s1-a3", branch: "pstack/s1-a3", sandboxRunId: undefined, sandboxStart: undefined, checkout: undefined });
	const container = new FakeContainer();
	container.sessions = true;
	const w = await containerSession(container, ["Continue"]);
	assert.equal(w.manager.started.length, 1);
	assert.deepEqual(w.manager.started[0].worktree, { branch: "pstack/s1-a3", dir: "/work/trees/s1-a3" });
	const report = w.nextMessage();
	w.manager.finish("a3", undefined);
	assert.ok((await report).endsWith("Branch pstack/s1-a3 is in the host repo."));
	assert.ok(!container.calls.includes("git rev-parse HEAD"), "no start read from the tree");
	assert.ok(!container.calls.some((c) => c.startsWith("git rev-list")), "nothing counted from a start it does not have");
	assert.ok(container.calls.includes("export pstack/s1-a3"));
});

// ---- /reload and /refresh ----

const REFRESH_NOTE = "Your skills, agent instructions or project context were updated. Carry on from where you were.";
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HANG = "setInterval(() => {}, 1000);";
const printEvents = (events: object[]) => `process.stdout.write(${JSON.stringify(events.map((e) => `${JSON.stringify(e)}\n`).join(""))});`;
/** Waits for the gate file, then prints the events and keeps running. */
const gated = (gate: string, events: object[]) =>
	`const fs = require("fs"); const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(gate)})) return; clearInterval(t); ${printEvents(events)} ${HANG} }, 10);`;
const TOOLS_TURN = [
	{ type: "tool_execution_start", toolName: "read", toolCallId: "t1", args: { path: "f.ts" } },
	{ type: "tool_execution_end", toolCallId: "t1", result: { content: [] } },
	{ type: "turn_end", message: { role: "assistant" }, toolResults: [{ role: "toolResult", toolCallId: "t1" }] },
];
const LAST_REPLY = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "all done" }], stopReason: "stop" } };

/** A LaunchingContainer that runs the agent image `tag`, as a ContainerSandbox says through its image getter. */
class ImageContainer extends LaunchingContainer {
	constructor(
		scripts: string[],
		private readonly tag: string,
	) {
		super(scripts);
	}
	get image(): string {
		return this.tag;
	}
}

/** The host sandbox, whose nth launch runs the nth node script and whose stopRun kills the process. */
class LaunchingPlain extends PlainSandbox {
	readonly calls: string[] = [];
	private launches = 0;
	constructor(private readonly scripts: string[]) {
		super({ runCommand: async () => OK, exec: async () => ({ stdout: "", stderr: "" }), createWorktree: async () => ({ branch: "b", dir: dirs.wt }) });
	}
	override async launchPi(): Promise<PiLaunch> {
		const source = this.scripts[this.launches++];
		this.calls.push(`launch ${this.launches}`);
		return { command: process.execPath, args: ["-e", source], cwd: ".", env: process.env, cleanup: () => {} };
	}
	override async stopRun(_runId: string, pid: number | undefined, exited?: () => boolean): Promise<void> {
		this.calls.push("stop");
		if (pid !== undefined && !exited?.()) process.kill(pid);
	}
}

/** Resolves once `ok()` holds; fails the test after 5 s instead of hanging it. */
async function until(ok: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!ok()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 5));
	}
}

/** Pi's /reload: the session's runtime shuts down, and a new one starts on the core it left. */
async function reload(w: ReturnType<typeof setup>, deps: Parameters<typeof setup>[2] = {}) {
	await w.emit("session_shutdown", { reason: "reload" }, w.ctx);
	const next = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await next.emit("session_start", { reason: "reload" }, next.ctx);
	return next;
}

const refreshNotes = (notes: string[]) => notes.filter((note) => note.startsWith("Refreshing"));

async function stopEverything(manager: SubagentManager): Promise<void> {
	manager.stopAll();
	await Promise.all(manager.runs.map((run) => run.done));
}

test("reload marks running subagents and notifies how many", async () => {
	// The image the session's container runs is the one pstack and Pi's settings would build now.
	const container = new ImageContainer([HANG, HANG, HANG], agentImageTag(dirs.home, PKG_DIR, undefined));
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "one", prompt: "p" });
	await w.tool("task", { description: "two", prompt: "p" });
	await w.tool("task", { description: "three", prompt: "p" });
	manager.stop("a3");
	await manager.get("a3")?.done;
	const next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), ["Refreshing 2 subagents at their next safe break."]);
	assert.deepEqual(manager.runs.map((run) => [run.id, run.refreshPending ?? false]), [["a1", true], ["a2", true], ["a3", false]]);
	await stopEverything(manager);
});

test("the refresh notice says a restart is needed only when the agent image changed", async () => {
	const container = new ImageContainer([HANG], "pstack-agent:000000000000");
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "one", prompt: "p" });
	const next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), ["Refreshing 1 subagents at their next safe break. Extension and Pi changes apply after you restart Pi."]);
	await stopEverything(manager);
});

test("reload with no running subagents says nothing", async () => {
	const container = new ImageContainer([HANG], "pstack-agent:000000000000");
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "one", prompt: "p" });
	await stopEverything(manager);
	const next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), []);
	assert.deepEqual(container.calls.filter((call) => call.startsWith("launch")), ["launch 1"]);
});

test("only a reload refreshes: a resume, a new session or a new core leaves running subagents alone", async () => {
	const container = new ImageContainer([HANG], agentImageTag(dirs.home, PKG_DIR, undefined));
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	// A first session_start that says reload makes a new core: nothing of its own runs to refresh.
	await w.emit("session_start", { reason: "reload" }, w.ctx);
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "one", prompt: "p" });
	let current = w;
	for (const reason of ["resume", "new", "fork", "startup"]) {
		await current.emit("session_shutdown", { reason }, current.ctx);
		current = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
		await current.emit("session_start", { reason }, current.ctx);
		assert.deepEqual(refreshNotes(current.calls.notes), [], reason);
		assert.ok(!manager.get("a1")?.refreshPending, reason);
	}
	const next = await reload(current, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), ["Refreshing 1 subagents at their next safe break."]);
	await stopEverything(manager);
});

test("/refresh calls ctx.reload", async () => {
	const w = setup();
	await w.start();
	let reloads = 0;
	(w.ctx as Record<string, unknown>).reload = async () => {
		reloads++;
	};
	await w.command("refresh", "");
	assert.equal(reloads, 1);
});

test("a refreshed role run gets the edited role file", async () => {
	const agentsDir = join(dirs.repo, ".pi", "pstack", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const packaged = readFileSync(join(PKG_DIR, "agents", "code-writer.md"), "utf8");
	const head = packaged.slice(0, packaged.indexOf("\n---", 4) + 5);
	writeFileSync(join(agentsDir, "code-writer.md"), `${head}\nOLD INSTRUCTIONS for the code writer.\n`);
	saveSmall({ stage: "code", ...CONTAINER_STORY }, { isolation: "container", engine: "docker" });
	const gate = join(dirs.home, "gate");
	const container = new ImageContainer([gated(gate, TOOLS_TURN), printEvents([LAST_REPLY])], agentImageTag(dirs.home, PKG_DIR, undefined));
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(await w.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), /^Started subagent a1 /);
	const run = manager.get("a1") as SubagentRun;

	writeFileSync(join(agentsDir, "code-writer.md"), `${head}\nNEW INSTRUCTIONS for the code writer.\n`);
	const next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), ["Refreshing 1 subagents at their next safe break."]);
	writeFileSync(gate, "");
	await run.done;
	assert.deepEqual(container.calls.filter((call) => call === "stop" || call.startsWith("launch")), ["launch 1", "stop", "launch 2"]);
	const [first, second] = container.given;
	assert.match(first.agentPrompt ?? "", /OLD INSTRUCTIONS/);
	assert.match(second.agentPrompt ?? "", /NEW INSTRUCTIONS/);
	assert.doesNotMatch(second.agentPrompt ?? "", /OLD INSTRUCTIONS/);
	assert.equal(second.args.at(-1), REFRESH_NOTE);
	assert.equal(run.status, "done");
});

test("a run the isolation policy refuses by its break is not stopped, and a later reload does not mark it", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const gate = join(dirs.home, "gate");
	const host = new LaunchingPlain([gated(gate, TOOLS_TURN), gated(gate, TOOLS_TURN)]);
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { sandbox: host, chooseSandbox: async (): Promise<Chosen> => ({ sandbox: host, status: NO_ENGINE }) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "own", prompt: "p" }), /^Started subagent a1 /);
	assert.match(await w.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), /^Started subagent a2 /);
	let next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), ["Refreshing 2 subagents at their next safe break."]);

	// requireIsolation goes on before either reaches its break (the next own task reads workflow.json): neither may start again on the host.
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), '{"requireIsolation":true}');
	assert.match(await next.tool("task", { description: "more", prompt: "p" }), /^requireIsolation is on in workflow\.json/);
	assert.ok(manager.runs.every((run) => run.refreshPending));
	writeFileSync(gate, "");
	await until(() => manager.runs.every((run) => run.activity === "read f.ts"), "both breaks");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(manager.runs.every((run) => !run.refreshPending), "unmarked at the break");
	assert.deepEqual(host.calls, ["launch 1", "launch 2"], "never stopped for a refresh, never relaunched");
	assert.ok(manager.runs.every((run) => run.status === "running"));

	// A later reload does not mark them either.
	next = await reload(next, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), []);
	assert.ok(manager.runs.every((run) => !run.refreshPending));
	await stopEverything(manager);
});

test("a core made before refresh existed does nothing on reload", async () => {
	const container = new ImageContainer([HANG, HANG], "pstack-agent:000000000000");
	const manager = new SubagentManager(() => {});
	const deps = { manager: manager as FakeManager, deps: { chooseSandbox: async () => DOCKER(container) } };
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ...deps });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "one", prompt: "p" });
	const core = cores().get(dirs.repo) as unknown as { manager: Record<string, unknown>; orchestrator: Record<string, unknown> };
	core.manager.refreshAll = undefined;
	let next = await reload(w, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), []);
	// A manager that can refresh, under an orchestrator that cannot check the isolation policy: nothing is refreshed either.
	delete core.manager.refreshAll;
	core.orchestrator.relaunchProblem = undefined;
	next = await reload(next, deps);
	assert.deepEqual(refreshNotes(next.calls.notes), []);
	assert.ok(!manager.get("a1")?.refreshPending);
	await stopEverything(manager);
});

test("own runs and ducks re-read their agent file for a refresh; a general agent has none", async () => {
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5" });
	await w.start();
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "typed", prompt: "p", subagent_type: "poteto-agent" });
	await w.tool("task", { description: "general", prompt: "p" });
	assert.match(await w.tool("task", { role: "rubber-duck", description: "duck", prompt: "p" }), /^Started rubber duck a3 as rubber-duck-openai/);
	const [typed, general, duck] = w.manager.started;
	assert.ok(typed.agentPrompt);
	assert.equal(typed.agentSource?.(), typed.agentPrompt);
	assert.equal(general.agentSource, undefined);

	const agentsDir = join(dirs.repo, ".pi", "pstack", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const packaged = readFileSync(join(PKG_DIR, "agents", "rubber-duck-openai.md"), "utf8");
	const head = packaged.slice(0, packaged.indexOf("\n---", 4) + 5);
	writeFileSync(join(agentsDir, "rubber-duck-openai.md"), `${head}\nEDITED DUCK instructions.\n`);
	assert.match(duck.agentSource?.() ?? "", /^EDITED DUCK instructions\./);

	// A bad edit keeps the prompt the run has, and says why in the log.
	writeFileSync(join(agentsDir, "rubber-duck-openai.md"), "---\nname: rubber-duck-openai\nkind: reviewer\n---\nno model\n");
	assert.equal(duck.agentSource?.(), undefined);
	const log = readFileSync(join(dirs.repo, ".pi", "pstack", "pstack.log"), "utf8");
	assert.match(log, /a3 .*rubber-duck-openai.*missing model/);
});

test("a role run's refresh keeps its prompt when the role file is gone or malformed, with a warning", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const agentsDir = join(dirs.repo, ".pi", "pstack", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5" });
	await w.start();
	assert.match(await w.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), /^Started subagent a1 /);
	const [role] = w.manager.started;
	assert.equal(role.agentSource?.(), role.agentPrompt, "unchanged files give the same prompt");
	writeFileSync(join(agentsDir, "code-writer.md"), "---\nname: code-writer\nkind: author\n---\nno model\n");
	assert.equal(role.agentSource?.(), undefined);
	assert.match(readFileSync(join(dirs.repo, ".pi", "pstack", "pstack.log"), "utf8"), /a1 .*code-writer.*missing model/);
});
