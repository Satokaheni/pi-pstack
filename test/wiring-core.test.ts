import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import type { ToolOutput } from "../extensions/pstack/mechanics.ts";
import { PlainSandbox, type Tree } from "../extensions/pstack/sandbox.ts";
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";
import { ALL_MODELS, dirs, FakeManager, freshDirs, readState, removeDirs, saveSmall, setup, story } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const REMOTE = "pstack never merges PRs or deletes remote branches; the user does that.";
const OK = { code: 0, output: "ok", timedOut: false };

/** Saves an epic-size epic, running and approved, with these stories. */
function saveStories(stories: Record<string, Partial<StoryState>>): EpicState {
	const state: EpicState = { ...startEpic("Shop", "epic", Date.UTC(2026, 11, 12), DEFAULT_STEPS), phase: "running", approved: true };
	state.stories = {};
	for (const [id, over] of Object.entries(stories)) {
		const base = story({});
		state.stories[id] = { ...base, ...over, spec: { ...base.spec, id, title: `Story ${id}`, ...over.spec } };
	}
	state.order = Object.keys(stories);
	saveEpic(dirs.repo, state);
	return state;
}

/** An exec fake: answers by the start of "file args", records every call. */
function execAnswers(answers: Record<string, ToolOutput>, seen: string[]) {
	return async (file: string, args: string[]): Promise<ToolOutput> => {
		const line = `${file} ${args.join(" ")}`;
		seen.push(line);
		const key = Object.keys(answers).find((prefix) => line.startsWith(prefix));
		return key ? answers[key] : { stdout: "", stderr: "" };
	};
}

const failed = (stderr: string): ToolOutput => ({ stdout: "", stderr, error: new Error(stderr) });

const toolCall = (toolName: string, input: Record<string, unknown>) => ({ type: "tool_call", toolName, toolCallId: "t", input });

// ---- the shared core (session replacement) ----

test("a replaced session adopts the core: no duplicate spawn, tests or PR, and the old Pi is left alone", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const first = setup();
	await first.start();
	assert.match(await first.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), /Started/);
	await first.emit("session_shutdown", { reason: "new" }, first.ctx);
	const oldCalls = first.log.length;
	const oldMessages = first.messages.length;

	const second = setup(ALL_MODELS, OK, { manager: new FakeManager() });
	await second.start();
	// Adopted, not restarted: the live run stays recorded and nothing due on a restart runs again.
	assert.deepEqual(readState(state.slug).stories.s1.running, ["a1"]);
	assert.equal(first.calls.commands.length, 0);
	assert.equal(first.calls.prs.length, 0);
	assert.equal(second.manager.started.length, 0, "the new runtime's own manager is unused");
	assert.ok(!second.active().includes("edit"), "orchestrator mode applies to the new session's tools");
	assert.match(await second.tool("epic", { action: "status" }), new RegExp(state.slug));
	const again = await second.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" });
	assert.doesNotMatch(again, /Started/);
	assert.equal(first.manager.started.length, 1);

	const message = second.nextMessage();
	first.manager.finish("a1", {});
	const text = await message;
	assert.match(text, /npm test/);
	assert.equal(first.calls.commands.length, 1, "the tests ran once");
	assert.equal(first.log.length, oldCalls, "the replaced Pi was never called");
	assert.equal(first.messages.length, oldMessages);
	assert.deepEqual(readdirSync(join(dirs.repo, ".pi", "pstack", "epics")), [state.slug]);
	assert.equal(readState(state.slug).stories.s1.stage, "code-review");
});

test("a message with no live session is dropped and logged, and the next session still sees the result", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const first = setup();
	await first.start();
	await first.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" });
	await first.emit("session_shutdown", { reason: "resume" }, first.ctx);
	const oldCalls = first.log.length;
	first.manager.finish("a1", {});
	const log = join(dirs.repo, ".pi", "pstack", "pstack.log");
	for (let i = 0; i < 50 && !existsSync(log); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.match(readFileSync(log, "utf8"), /dropped a pstack message: no live session/);
	assert.equal(first.log.length, oldCalls);
	assert.equal(readState(state.slug).stories.s1.stage, "code-review");

	const second = setup();
	await second.start();
	assert.match(await second.tool("epic", { action: "status" }), /code-review/);
});

test("quit stops the runs and ends the core; the next start recovers from disk", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const first = setup();
	await first.start();
	await first.tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" });
	await first.emit("session_shutdown", { reason: "quit" }, first.ctx);
	assert.equal(first.manager.runs[0].status, "stopped");
	const second = setup();
	await second.start();
	const { running, cutOff, noResults } = readState(state.slug).stories.s1;
	assert.deepEqual({ running, cutOff, noResults }, { running: ["a1"], cutOff: ["a1"], noResults: undefined }, "the recorded run waits on the user's choice");
});

// ---- orchestrator mode: the allowlist ----

test("orchestrator mode keeps only allowed tools, plus workflow.json orchestratorAllowTools", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ orchestratorAllowTools: ["mcp__docs__search"] }));
	const { pi, start, emit, ctx, active, command } = setup();
	for (const name of ["powershell", "mcp__docs__search", "mcp__fs__write_file"]) (pi as { registerTool(t: { name: string }): void }).registerTool({ name });
	await start();
	assert.deepEqual(
		[...active()].sort(),
		["ask_user", "bash", "epic", "find", "grep", "ls", "mcp__docs__search", "notes", "read", "save_report", "task", "task_control", "todo"],
	);
	for (const name of ["powershell", "mcp__fs__write_file", "edit", "write"]) {
		const blocked = (await emit("tool_call", toolCall(name, { command: "Get-ChildItem", path: "x" }), ctx)) as { block: boolean; reason: string };
		assert.equal(blocked?.block, true, name);
		assert.match(blocked.reason, /task tool with a role/);
	}
	assert.equal(await emit("tool_call", toolCall("mcp__docs__search", { q: "x" }), ctx), undefined);
	await command("orchestrator", "off");
	assert.ok(active().includes("powershell") && active().includes("mcp__fs__write_file") && active().includes("edit"));
	assert.equal(await emit("tool_call", toolCall("mcp__fs__write_file", {}), ctx), undefined);
});

test("the user is told when workflow.json changes auto mode or the orchestrator's extra tools mid-session", async () => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	const workflow = join(dirs.repo, ".pi", "pstack", "workflow.json");
	writeFileSync(workflow, JSON.stringify({ autoMode: false }));
	const { start, tool, calls } = setup();
	await start();
	await tool("epic", { action: "status" });
	assert.ok(!calls.notes.some((n) => /workflow\.json changed/.test(n)), calls.notes.join("\n"));
	writeFileSync(workflow, JSON.stringify({ autoMode: true, orchestratorAllowTools: ["edit"] }));
	await tool("epic", { action: "start", name: "Checkout flow", size: "small" });
	const note = calls.notes.find((n) => /workflow\.json changed/.test(n)) ?? "";
	assert.match(note, /autoMode false → true/);
	assert.match(note, /orchestratorAllowTools \[\] → \[edit\]/);
});

test("before each shell command the shared empty gh config folder is emptied again", async () => {
	const { start, emit, ctx } = setup();
	await start();
	const ghDir = join(dirs.home, ".pi", "agent", "pstack", "no-gh-config");
	mkdirSync(ghDir, { recursive: true });
	writeFileSync(join(ghDir, "hosts.yml"), "github.com:\n  user: me\n");
	assert.equal(await emit("tool_call", toolCall("bash", { command: "ls" }), ctx), undefined);
	assert.deepEqual(readdirSync(ghDir), []);
});

// ---- agent pushes (round 3) ----

const gitIn = (args: string[]) => execFileSync("git", args, { cwd: dirs.repo, stdio: "ignore" });

test("subagents and the orchestrating main session never push", async () => {
	const main = setup();
	await main.start();
	const push = toolCall("bash", { command: "git push -u origin pstack/s1" });
	assert.match(((await main.emit("tool_call", push, main.ctx)) as { reason: string }).reason, /never push/);
	process.env.PSTACK_SUBAGENT_ID = "a9";
	process.env.PSTACK_STAGE = "code";
	const sub = setup();
	await sub.start();
	assert.match(((await sub.emit("tool_call", push, sub.ctx)) as { reason: string }).reason, /never push/);
	assert.match(((await sub.emit("tool_call", toolCall("powershell", { command: "git push origin pstack/s1" }), sub.ctx)) as { reason: string }).reason, /never push/);
});

test("with orchestrator mode off the user's session pushes, but not through a push mapping or onto the base branch", async () => {
	gitIn(["symbolic-ref", "HEAD", "refs/heads/pstack/s1"]);
	const { start, emit, ctx, command } = setup();
	await start();
	await command("orchestrator", "off");
	const bash = (cmd: string) => emit("tool_call", toolCall("bash", { command: cmd }), ctx) as Promise<{ reason: string } | undefined>;
	assert.equal(await bash("git push -u origin pstack/s1"), undefined);
	assert.equal(await bash("git push --force-with-lease"), undefined);
	gitIn(["config", "remote.origin.push", "refs/heads/pstack/s1:refs/heads/main"]);
	assert.match((await bash("git push origin pstack/s1"))?.reason ?? "", /remote\.origin\.push/);
	gitIn(["config", "--unset", "remote.origin.push"]);
	gitIn(["config", "push.default", "matching"]);
	assert.match((await bash("git push"))?.reason ?? "", /push\.default/);
	gitIn(["config", "--unset", "push.default"]);
	gitIn(["symbolic-ref", "HEAD", "refs/heads/main"]);
	assert.match((await bash("git push"))?.reason ?? "", /base branch/);
	assert.match((await bash("git push origin HEAD"))?.reason ?? "", /base branch/);
	// origin/HEAD names the base when it is set: here dev, a name not on the usual list.
	gitIn(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/dev"]);
	gitIn(["symbolic-ref", "HEAD", "refs/heads/dev"]);
	assert.match((await bash("git push"))?.reason ?? "", /dev, the base branch/);
	assert.match((await bash("git push origin pstack/s1:dev"))?.reason ?? "", /dev/);
	assert.equal(await bash("git status"), undefined);
	// Another repository on its base branch, reached with -C or cd (I-2), and a folder that is no repository.
	gitIn(["symbolic-ref", "HEAD", "refs/heads/pstack/s1"]);
	const other = join(dirs.wt, "other");
	execFileSync("git", ["init", "-q", "-b", "main", other], { stdio: "ignore" });
	const slash = other.replace(/\\/g, "/");
	assert.equal(await bash("git push origin pstack/s1"), undefined);
	assert.match((await bash(`git -C ${slash} push`))?.reason ?? "", /main, the base branch/);
	assert.match((await bash(`cd ${slash} && git push origin HEAD`))?.reason ?? "", /main, the base branch/);
	assert.match((await bash(`git --git-dir=${slash}/.git push origin @`))?.reason ?? "", /main, the base branch/);
	execFileSync("git", ["config", "remote.origin.push", "HEAD:refs/heads/main"], { cwd: other, stdio: "ignore" });
	assert.match((await bash(`cd ${slash} && git push origin pstack/s1`))?.reason ?? "", /remote\.origin\.push/);
	assert.match((await bash(`cd ${dirs.home.replace(/\\/g, "/")} && git push origin pstack/s1`))?.reason ?? "", /not a git repository/);
});

// ---- merging and remote branch deletion, in every session ----

test("merges and remote branch deletions are blocked in the main session, in either mode", async () => {
	const { start, emit, ctx, command } = setup();
	await start();
	for (const mode of ["on", "off"]) {
		await command("orchestrator", mode);
		for (const [name, cmd] of [
			["bash", "gh pr merge 3 --squash"],
			["bash", 'bash -c "git push origin --delete pstack/s1"'],
			["bash", "echo $(gh api -X DELETE repos/o/r/git/refs/heads/b)"],
			["powershell", "git push origin :pstack/s1"],
		]) {
			const blocked = (await emit("tool_call", toolCall(name, { command: cmd }), ctx)) as { block: boolean; reason: string };
			assert.equal(blocked?.block, true, `${mode}: ${cmd}`);
			assert.ok(blocked.reason.startsWith(REMOTE), blocked.reason);
		}
	}
	assert.equal(await emit("tool_call", toolCall("bash", { command: "git push -u origin pstack/s1" }), ctx), undefined);
});

test("merges and remote branch deletions are blocked in subagents too", async () => {
	process.env.PSTACK_SUBAGENT_ID = "a4";
	process.env.PSTACK_DEPTH = "1";
	const { start, emit, ctx, tools } = setup();
	await start();
	assert.ok(!tools.has("epic"));
	const blocked = (await emit("tool_call", toolCall("bash", { command: "gh pr close 4 --delete-branch" }), ctx)) as { block: boolean; reason: string };
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /never merges PRs.*gh pr close --delete-branch/);
	assert.equal(await emit("tool_call", toolCall("bash", { command: "git commit -m x" }), ctx), undefined);
	assert.equal(await emit("tool_call", toolCall("edit", { path: "f" }), ctx), undefined, "a role subagent may edit");
});

test("a non-shell tool that merges or deletes a branch is refused in every session, in either mode", async () => {
	const { start, emit, ctx, command } = setup();
	await start();
	for (const mode of ["on", "off"]) {
		await command("orchestrator", mode);
		const blocked = (await emit("tool_call", toolCall("mcp__github__merge_pull_request", { pullNumber: 3 }), ctx)) as { block: boolean; reason: string };
		assert.equal(blocked?.block, true, mode);
		assert.ok(blocked.reason.startsWith(REMOTE));
	}
	process.env.PSTACK_SUBAGENT_ID = "a4";
	process.env.PSTACK_DEPTH = "1";
	const sub = setup();
	await sub.start();
	assert.equal(((await sub.emit("tool_call", toolCall("delete_branch", { branch: "pstack/s1" }), sub.ctx)) as { block: boolean }).block, true);
});

/** An epic at its issues step, with story s2 depending on s1. */
function saveAtIssues(): EpicState {
	const state: EpicState = { ...startEpic("Shop", "epic", Date.UTC(2026, 11, 12), DEFAULT_STEPS), phase: "issues", approved: true };
	state.stories = { s1: story({}), s2: story({ spec: { id: "s2", title: "Story s2", acceptance: ["it works"], dependsOn: ["s1"] } }) };
	state.order = ["s1", "s2"];
	saveEpic(dirs.repo, state);
	return state;
}

const DRAFTS = {
	epic: { title: "Shop", body: "The shop epic." },
	stories: { s1: { title: "Cart", body: "- [ ] cart works" }, s2: { title: "Checkout", body: "- [ ] checkout works" } },
};

/** gh as GitHub answers it: issue create prints the new issue's URL, the issue read prints its id. Records each call and the body it sent. */
function fakeGh(seen: { line: string; cwd: string; body?: string }[], fail?: string) {
	let next = 40;
	return async (file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		const line = `${file} ${args.join(" ")}`;
		const bodyAt = args.indexOf("--body-file");
		seen.push({ line, cwd, body: bodyAt >= 0 ? readFileSync(args[bodyAt + 1], "utf8") : undefined });
		if (fail && line.startsWith(fail)) return failed("HTTP 502");
		if (line.startsWith("gh issue create")) return { stdout: `https://github.com/o/r/issues/${next++}\n`, stderr: "" };
		const read = /^gh api repos\/\{owner\}\/\{repo\}\/issues\/(\d+) --jq \.id$/.exec(line);
		return { stdout: read ? `${900 + Number(read[1])}\n` : "", stderr: "" };
	};
}

test("create-issues runs gh issue create for the epic and each story, then links sub-issues", async () => {
	const state = saveAtIssues();
	const seen: { line: string; cwd: string; body?: string }[] = [];
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, OK, { deps: { exec: fakeGh(seen) } });
	await start();
	assert.match(await tool("task", { role: "issue-writer", description: "issues", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", DRAFTS);
	const text = await message;
	const file = (line: string) => line.replace(/--body-file \S+/, "--body-file <f>");
	assert.deepEqual(
		seen.map((call) => file(call.line)),
		[
			"gh issue create --title Shop --body-file <f>",
			"gh issue create --title Cart --body-file <f>",
			"gh issue create --title Checkout --body-file <f>",
			"gh api repos/{owner}/{repo}/issues/41 --jq .id",
			"gh api repos/{owner}/{repo}/issues/42 --jq .id",
			"gh api --method POST repos/{owner}/{repo}/issues/40/sub_issues -F sub_issue_id=941",
			"gh api --method POST repos/{owner}/{repo}/issues/40/sub_issues -F sub_issue_id=942",
		],
	);
	assert.ok(seen.every((call) => call.cwd === dirs.repo), "gh runs in the main checkout");
	assert.equal(seen[0].body, "The shop epic.");
	assert.match(seen[2].body ?? "", /^- \[ \] checkout works\n\nDepends on #41\nPart of #40\n?$/);
	assert.match(text, /issues\/40/);
	const saved = readState(state.slug);
	assert.equal(saved.epicIssue, 40);
	assert.equal(saved.stories.s1.issue, 41);
	assert.equal(saved.stories.s2.issue, 42);
	assert.equal(saved.phase, "running");
});

test("a failed gh call leaves the issues step in place and lists the issues already created", async () => {
	const state = saveAtIssues();
	const seen: { line: string; cwd: string; body?: string }[] = [];
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, OK, { deps: { exec: fakeGh(seen, "gh issue create --title Checkout") } });
	await start();
	await tool("task", { role: "issue-writer", description: "issues", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", DRAFTS);
	const text = await message;
	assert.match(text, /gh issue create --title Checkout/);
	assert.match(text, /HTTP 502/);
	assert.match(text, /https:\/\/github\.com\/o\/r\/issues\/40/);
	assert.match(text, /https:\/\/github\.com\/o\/r\/issues\/41/);
	assert.equal(seen.length, 3, "nothing runs after the failed call");
	const saved = readState(state.slug);
	assert.equal(saved.phase, "issues");
	assert.equal(saved.epicIssue, undefined);
});

test("the main session's bash runs without GitHub credentials while orchestrator mode is on", async () => {
	const { start, tools, ctx, command } = setup();
	await start();
	assert.ok(tools.has("bash") && tools.has("powershell"), "pstack wraps both shells");
	const run = async () => {
		const shellCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "s", getSessionFile: () => undefined } };
		const result = await tools.get("bash").execute("t", { command: 'echo "[$GH_TOKEN]"' }, undefined, undefined, shellCtx);
		return result.content.map((part: { text: string }) => part.text).join("");
	};
	process.env.GH_TOKEN = "user-token";
	try {
		assert.match(await run(), /\[\]/);
		await command("orchestrator", "off");
		assert.match(await run(), /\[user-token\]/, "with orchestrator mode off the user drives the session, with their credentials");
	} finally {
		delete process.env.GH_TOKEN;
	}
});

test("subagents keep Pi's own shells: they start without credentials", async () => {
	process.env.PSTACK_SUBAGENT_ID = "a6";
	process.env.PSTACK_DEPTH = "1";
	const { tools } = setup();
	assert.ok(!tools.has("bash") && !tools.has("powershell"));
});

// ---- role subagents' helpers (I2) ----

test("a role subagent's task starts only read-only helpers on the role's own model", async () => {
	Object.assign(process.env, {
		PSTACK_SUBAGENT_ID: "a7",
		PSTACK_DEPTH: "1",
		PSTACK_STAGE: "proof",
		PSTACK_RESULT: "proof",
		PSTACK_ROLE: "runtime-prover",
		PSTACK_STORY: "s1",
		PSTACK_FORCE_MODEL: "anthropic/claude-haiku-4-5",
		PSTACK_FORCE_THINKING: "low",
	});
	try {
		const { start, tool, manager } = setup();
		await start();
		for (const params of [{ model: "opus xhigh" }, { worktree: true }, { role: "code-writer" }]) {
			assert.match(await tool("task", { description: "x", prompt: "p", ...params }), /role subagent|read-only helper|main session/, JSON.stringify(params));
		}
		assert.equal(manager.started.length, 0);
		const report = tool("task", { description: "write the fake", prompt: "p", readonly: false });
		const started = manager.started[0];
		assert.equal(started.readonly, true);
		assert.deepEqual(started.env, { PSTACK_READONLY_HELPER: "1" });
		assert.equal(started.model, "anthropic/claude-haiku-4-5");
		assert.equal(started.thinking, "low");
		manager.finish("a1", undefined);
		await report;
	} finally {
		delete process.env.PSTACK_FORCE_MODEL;
		delete process.env.PSTACK_FORCE_THINKING;
	}
});

test("a helper below a role keeps the role's model", async () => {
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a8", PSTACK_DEPTH: "2", PSTACK_READONLY_HELPER: "1", PSTACK_FORCE_MODEL: "anthropic/claude-haiku-4-5" });
	try {
		const { start, tool, manager } = setup();
		await start();
		assert.match(await tool("task", { description: "x", prompt: "p", model: "opus" }), /model/);
		const report = tool("task", { description: "x", prompt: "p" });
		assert.equal(manager.started[0].model, "anthropic/claude-haiku-4-5");
		manager.finish("a1", undefined);
		await report;
	} finally {
		delete process.env.PSTACK_FORCE_MODEL;
	}
});

// ---- read-only helpers ----

test("a role-less task in orchestrator mode is a read-only helper and takes no worktree", async () => {
	const { start, tool, manager, command } = setup();
	await start();
	const refused = await tool("task", { description: "try it", prompt: "p", worktree: true });
	assert.match(refused, /no worktree/);
	assert.equal(manager.started.length, 0);
	assert.match(await tool("task", { description: "look", prompt: "p" }), /Started/);
	assert.equal(manager.started[0].readonly, true);
	assert.deepEqual(manager.started[0].env, { PSTACK_READONLY_HELPER: "1" });
	await command("orchestrator", "off");
	await tool("task", { description: "look", prompt: "p" });
	assert.equal(manager.started[1].readonly, false);
	assert.equal(manager.started[1].env, undefined);
});

test("a read-only helper keeps the allowlist and the bash guard, and its tasks are helpers too", async () => {
	process.env.PSTACK_SUBAGENT_ID = "a2";
	process.env.PSTACK_DEPTH = "1";
	process.env.PSTACK_READONLY_HELPER = "1";
	const { start, emit, ctx, active, tool, manager } = setup();
	await start();
	assert.ok(!active().includes("edit") && !active().includes("write"));
	assert.ok(active().includes("read") && active().includes("report_step") && active().includes("task"));
	assert.equal(((await emit("tool_call", toolCall("edit", { path: "f" }), ctx)) as { block: boolean }).block, true);
	assert.equal(((await emit("tool_call", toolCall("bash", { command: "rm -rf src" }), ctx)) as { block: boolean }).block, true);
	assert.equal(await emit("tool_call", toolCall("bash", { command: "git log --oneline" }), ctx), undefined);
	assert.match(await tool("task", { description: "x", prompt: "p", worktree: true }), /no worktree/);
	// A subagent's tasks run in the foreground: the call returns once the run ends.
	const report = tool("task", { description: "look", prompt: "p", readonly: false });
	assert.equal(manager.started[0].readonly, true);
	assert.deepEqual(manager.started[0].env, { PSTACK_READONLY_HELPER: "1" });
	manager.finish("a1", undefined);
	assert.match(await report, /done/);
});

// ---- role spawns ----

test("role tasks refuse worktree, base_branch and cwd", async () => {
	const { start, tool, manager } = setup();
	await start();
	const text = await tool("task", { role: "code-writer", story: "s1", description: "x", prompt: "y", worktree: true, base_branch: "dev", cwd: "sub" });
	assert.match(text, /worktree, base_branch, cwd/);
	assert.equal(manager.started.length, 0);
});

test("an interrogator stays live until its review is recorded", async () => {
	saveSmall({ stage: "interrogate", risky: true, worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	let release: (() => void) | undefined;
	const { start, tool, manager, nextMessage } = setup(ALL_MODELS, OK, {
		deps: {
			// The proof rerun hangs until the test releases it.
			runCommand: () => new Promise((resolve) => (release = () => resolve({ code: 1, output: "boom", timedOut: false }))),
		},
	});
	await start();
	assert.match(await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", { verdict: "fail", findings: [{ title: "crash", severity: "blocker", proven: true, command: "npm run crash" }] });
	for (let i = 0; i < 50 && !release; i++) await new Promise((resolve) => setTimeout(resolve, 5));
	assert.ok(release, "the rerun started");
	const during = await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" });
	assert.match(during, /already running/);
	release?.();
	await message;
	assert.equal(manager.started.length, 1);
});

test("worktree base: a single dependency's branch", async () => {
	saveStories({
		s1: { stage: "done", branch: "pstack/s1", worktree: dirs.wt, base: "main", prUrl: "https://github.com/o/r/pull/1", started: true },
		s2: { stage: "impl", spec: { id: "s2", title: "s2", acceptance: [], dependsOn: ["s1"] } },
	});
	const made: (string | undefined)[] = [];
	const { start, tool } = setup(ALL_MODELS, OK, {
		deps: { createWorktree: async (_cwd, _label, _id, base) => (made.push(base), { branch: "pstack/s2-a1", dir: dirs.wt }) },
	});
	await start();
	assert.match(await tool("task", { role: "impl-planner", story: "s2", description: "plan", prompt: "p" }), /Started/);
	assert.deepEqual(made, ["pstack/s1"]);
	assert.equal(readState("2026-12-12-shop").stories.s2.base, "pstack/s1");
});

test("worktree base: origin/HEAD, fetched first; a failed fetch is reported", async () => {
	saveStories({ s1: { stage: "impl" } });
	const seen: string[] = [];
	const made: (string | undefined)[] = [];
	const { start, tool } = setup(ALL_MODELS, OK, {
		deps: {
			exec: execAnswers({ "git symbolic-ref": { stdout: "origin/main\n", stderr: "" }, "git fetch": failed("could not resolve host") }, seen),
			createWorktree: async (_cwd, _label, _id, base) => (made.push(base), { branch: "pstack/s1-a1", dir: dirs.wt }),
		},
	});
	await start();
	const text = await tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" });
	assert.match(text, /Started/);
	assert.match(text, /Could not fetch origin\/main/);
	assert.ok(seen.includes("git fetch origin main"));
	assert.deepEqual(made, ["origin/main"]);
	assert.equal(readState("2026-12-12-shop").stories.s1.base, "main");
});

test("worktree base: the current branch without origin/HEAD, else a refusal", async () => {
	saveStories({ s1: { stage: "impl" } });
	const seen: string[] = [];
	const made: (string | undefined)[] = [];
	let current: ToolOutput = { stdout: "dev\n", stderr: "" };
	const { start, tool, manager } = setup(ALL_MODELS, OK, {
		deps: {
			exec: async (file, args, cwd) => (args[0] === "rev-parse" ? current : execAnswers({ "git symbolic-ref": failed("not a symbolic ref") }, seen)(file, args)),
			createWorktree: async (_cwd, _label, _id, base) => (made.push(base), { branch: "pstack/s1-a1", dir: dirs.wt }),
		},
	});
	await start();
	current = { stdout: "HEAD\n", stderr: "" };
	const refused = await tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" });
	assert.match(refused, /Could not create the worktree for story s1: origin\/HEAD is not set/);
	assert.equal(manager.started.length, 0);
	current = { stdout: "dev\n", stderr: "" };
	assert.match(await tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" }), /Started/);
	assert.deepEqual(made, ["dev"]);
	assert.ok(!seen.some((line) => line.startsWith("git fetch")));
	assert.equal(readState("2026-12-12-shop").stories.s1.base, "dev");
});

test("a story with several dependencies waits until the user merges their PRs", async () => {
	const urls = ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"];
	saveStories({
		s1: { stage: "done", branch: "pstack/s1", prUrl: urls[0], started: true },
		s2: { stage: "done", branch: "pstack/s2", prUrl: urls[1], started: true },
		s3: { stage: "impl", spec: { id: "s3", title: "s3", acceptance: [], dependsOn: ["s1", "s2"] } },
	});
	const { start, tool, manager } = setup();
	await start();
	const text = await tool("task", { role: "impl-planner", story: "s3", description: "plan", prompt: "p" });
	assert.match(text, /merges their PRs/);
	for (const url of urls) assert.ok(text.includes(url), url);
	assert.equal(manager.started.length, 0);
});

test("a worktree made for a spawn that the re-check refuses is removed with its branch", async () => {
	saveStories({ s1: { stage: "impl" } });
	const seen: string[] = [];
	let dropping: Promise<unknown> | undefined;
	const answers = execAnswers({ "git rev-parse": { stdout: "main\n", stderr: "" } }, seen);
	const fake = setup(ALL_MODELS, OK, {
		deps: {
			exec: async (file, args, cwd) => {
				// The user drops the story while git works out the base.
				if (args[0] === "symbolic-ref") await (dropping = fake.command("story", "s1 drop"));
				return answers(file, args);
			},
		},
	});
	await fake.start();
	const text = await fake.tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" });
	await dropping;
	assert.doesNotMatch(text, /Started/);
	assert.equal(fake.manager.started.length, 0);
	assert.ok(seen.includes(`git worktree remove --force ${dirs.wt}`), seen.join("\n"));
	assert.ok(seen.includes("git branch -D pstack/s1-a1"));
});

// ---- /story ----

test("/story retry at pr opens the PR again, once, with a proof summary that has no output", async () => {
	const state = saveSmall({
		stage: "pr",
		worktree: dirs.wt,
		branch: "pstack/s1",
		base: "main",
		started: true,
		plan: { summary: "x", proofMethod: "local", proofDetail: "npm start", ports: [] },
		proof: { ok: true, method: "local", steps: [{ command: "npm start", output: "SECRET-OUTPUT" }], behavior: "It serves /version.", artifacts: ["shot.png"] },
	});
	let open: ((url: string) => void) | undefined;
	const bodies: string[] = [];
	const { start, command, nextMessage } = setup(ALL_MODELS, OK, {
		deps: {
			openPr: (opts) => {
				bodies.push(opts.body);
				// The PR due at startup fails; the retry's waits until the test opens it.
				if (bodies.length === 1) return Promise.reject(new Error("gh: not logged in"));
				return new Promise((resolve) => (open = resolve));
			},
		},
	});
	const resumed = nextMessage();
	await start();
	assert.match(await resumed, /could not be opened: gh: not logged in.*\/story s1 retry/s);
	const first = nextMessage();
	const second = nextMessage();
	await command("story", "s1 retry");
	await command("story", "s1 retry");
	// The second retry answers first: the PR is still opening.
	assert.match(await first, /already being handled/);
	open?.("https://github.com/o/r/pull/9");
	assert.match(await second, /PR https:\/\/github.com\/o\/r\/pull\/9/);
	assert.equal(bodies.length, 2);
	bodies.shift();
	assert.equal(bodies.length, 1);
	assert.match(bodies[0], /`npm start`: pass/);
	assert.ok(bodies[0].includes(join(epicDir(dirs.repo, state.slug), "proof", "s1")));
	assert.doesNotMatch(bodies[0], /SECRET-OUTPUT/);
	assert.equal(readState(state.slug).stories.s1.stage, "done");
});

test("pushes, PR calls and ls-remote run in the main checkout, not the story worktree", async () => {
	saveStories({
		s1: { stage: "done", branch: "pstack/s1", prUrl: "https://github.com/o/r/pull/1", started: true },
		// Stacked on s1 with no PR yet: ls-remote, then gh pr create.
		s2: { stage: "pr", worktree: dirs.wt, branch: "pstack/s2", base: "pstack/s1", started: true, spec: { id: "s2", title: "s2", acceptance: [], dependsOn: ["s1"] } },
		// A draft PR that already exists: push, then gh pr ready.
		s3: { stage: "pr", worktree: dirs.wt, branch: "pstack/s3", base: "main", started: true, prUrl: "https://github.com/o/r/pull/3", draft: true },
	});
	const { start, calls, nextMessage } = setup();
	const resumed = nextMessage();
	await start();
	await resumed;
	// The stories' PRs open one after another: wait for the last call.
	for (let i = 0; i < 200 && !calls.exec.some((call) => call.file === "gh" && call.args[0] === "pr"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	const credentialed = calls.exec.filter((call) => call.args[0] === "push" || call.args[0] === "ls-remote" || (call.file === "gh" && call.args[0] === "pr"));
	assert.deepEqual(credentialed.map((call) => `${call.file} ${call.args[0]}`).sort(), ["gh pr", "git ls-remote", "git push"]);
	assert.ok(credentialed.every((call) => call.cwd === dirs.repo), "git push, ls-remote and gh pr ready run in the main checkout");
	assert.deepEqual(calls.prs.map((opts) => opts.cwd), [dirs.repo], "gh pr create runs in the main checkout");
});

test("drop without a UI needs auto mode", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const { start, command, calls } = setup(ALL_MODELS, OK, { hasUI: false });
	await start();
	await command("story", "s1 drop");
	assert.match(calls.notes.at(-1) ?? "", /auto mode/);
	assert.equal(readState(state.slug).stories.s1.stage, "code");
	assert.equal(calls.exec.length, 0);
});

test("drop waits for its stopped runs to exit before removing the worktree", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true });
	const manager = new HeldStops();
	const { start, tool, command, calls, nextMessage } = setup(ALL_MODELS, OK, { manager });
	await start();
	await tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" });
	const message = nextMessage();
	await command("story", "s1 drop");
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.ok(!calls.exec.some((c) => c.args[0] === "worktree"), "nothing removed while the run is alive");
	manager.exit("a1");
	const text = await message;
	assert.match(text, /Stopped a1/);
	assert.ok(calls.exec.some((c) => c.args.join(" ") === `worktree remove --force ${dirs.wt}`));
});

/** stop() marks the run stopped, but it exits only when the test says so. */
class HeldStops extends FakeManager {
	private readonly held = new Map<string, () => void>();

	override stop(id: string): boolean {
		const run = this.runs.find((r) => r.id === id);
		if (!run || run.status !== "running") return false;
		this.held.set(id, () => {
			run.status = "stopped";
			this.finish(id, undefined);
			run.status = "stopped";
		});
		return true;
	}

	exit(id: string): void {
		this.held.get(id)?.();
	}
}

// ---- the sandbox's epic folder and branches ----

/** The host sandbox, with the epic folder and branch export recorded in `log` (with what had happened by then). */
class RecordingSandbox extends PlainSandbox {
	constructor(
		private readonly log: string[],
		private readonly manager: FakeManager,
		private readonly exportError?: string,
	) {
		super({
			runCommand: async () => OK,
			exec: async (_file, args) => ({ stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "" }),
			createWorktree: async () => ({ branch: "pstack/s1-a1", dir: dirs.wt }),
		});
	}

	override async seedEpic(mainRoot: string, slug: string): Promise<void> {
		this.log.push(`seed ${slug} in ${mainRoot} after ${this.manager.started.length} starts`);
	}

	override async syncEpic(mainRoot: string, slug: string): Promise<string[]> {
		this.log.push(`sync ${slug} in ${mainRoot}`);
		return ["Not copied from the epic folder: proof/s1/shot.png (symlink)."];
	}

	override async exportBranch(mainRoot: string, tree: Tree, since?: string): Promise<void> {
		this.log.push(`export ${tree.branch} from ${tree.dir} since ${since} into ${mainRoot}`);
		if (this.exportError) throw new Error(this.exportError);
	}
}

const START = "0123456789abcdef0123456789abcdef01234567";

test("a push exports the branch first", async () => {
	const state = saveSmall({ stage: "pr", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, startSha: START });
	const log: string[] = [];
	const manager = new FakeManager();
	const { start, nextMessage } = setup(ALL_MODELS, OK, {
		manager,
		deps: {
			sandbox: new RecordingSandbox(log, manager),
			openPr: async (opts) => (log.push(`push ${opts.branch} from ${opts.cwd}`), "https://github.com/o/r/pull/9"),
		},
	});
	const resumed = nextMessage();
	await start();
	assert.match(await resumed, /PR https:\/\/github.com\/o\/r\/pull\/9/);
	assert.deepEqual(log, [`export pstack/s1 from ${dirs.wt} since ${START} into ${dirs.repo}`, `push pstack/s1 from ${dirs.repo}`]);
	assert.equal(readState(state.slug).stories.s1.stage, "done");
});

test("a branch that cannot be exported is not pushed", async () => {
	const state = saveSmall({ stage: "pr", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, startSha: START });
	const log: string[] = [];
	const manager = new FakeManager();
	const { start, nextMessage } = setup(ALL_MODELS, OK, {
		manager,
		deps: {
			sandbox: new RecordingSandbox(log, manager, "the exported bundle for pstack/s1 is not a plain file"),
			openPr: async (opts) => (log.push(`push ${opts.branch}`), "https://github.com/o/r/pull/9"),
		},
	});
	const resumed = nextMessage();
	await start();
	assert.match(await resumed, /could not be opened: the exported bundle for pstack\/s1 is not a plain file/);
	assert.ok(!log.some((line) => line.startsWith("push")), log.join("\n"));
	assert.equal(readState(state.slug).stories.s1.stage, "pr");
});

test("a role run gets the epic folder seeded before it starts and synced after; committed author work is exported", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test", startSha: START });
	const log: string[] = [];
	const manager = new FakeManager();
	const { start, tool, nextMessage } = setup(ALL_MODELS, OK, { manager, deps: { sandbox: new RecordingSandbox(log, manager) } });
	await start();
	assert.match(await tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" }), /Started/);
	assert.deepEqual(log, [`seed ${state.slug} in ${dirs.repo} after 0 starts`]);
	const message = nextMessage();
	manager.finish("a1", {});
	const text = await message;
	assert.deepEqual(log.slice(1), [`sync ${state.slug} in ${dirs.repo}`, `export pstack/s1 from ${dirs.wt} since ${START} into ${dirs.repo}`]);
	assert.match(text, /Not copied from the epic folder: proof\/s1\/shot\.png \(symlink\)\./);
});

test("a spawn whose epic folder cannot be seeded does not start, and its new worktree goes", async () => {
	saveSmall({ stage: "impl" });
	const log: string[] = [];
	const manager = new FakeManager();
	const sandbox = new RecordingSandbox(log, manager);
	sandbox.seedEpic = async () => {
		throw new Error("cp: cannot overwrite directory");
	};
	sandbox.removeWorktree = async (_mainRoot, tree) => (log.push(`remove ${tree.dir} ${tree.branch}`), undefined);
	const seen: string[] = [];
	const { start, tool } = setup(ALL_MODELS, OK, {
		manager,
		deps: { sandbox, exec: execAnswers({ "git rev-parse": { stdout: "main\n", stderr: "" } }, seen) },
	});
	await start();
	const text = await tool("task", { role: "impl-planner", story: "s1", description: "plan", prompt: "p" });
	assert.match(text, /Could not copy the epic folder into the sandbox: cp: cannot overwrite directory/);
	assert.equal(manager.started.length, 0);
	assert.deepEqual(log, [`remove ${dirs.wt} pstack/s1-a1`]);
});

test("an author run whose branch cannot be exported says so in a whole sentence, and still records the run", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test", startSha: START });
	const manager = new FakeManager();
	const { start, tool, nextMessage } = setup(ALL_MODELS, OK, { manager, deps: { sandbox: new RecordingSandbox([], manager, "git fetch of the exported bundle for pstack/s1 failed: fatal: bad object") } });
	await start();
	await tool("task", { role: "code-writer", story: "s1", description: "write code", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", {});
	assert.match(await message, /could not export branch pstack\/s1 to the host repo: git fetch of the exported bundle for pstack\/s1 failed: fatal: bad object\. It is exported again before its push\./);
	assert.equal(readState(state.slug).stories.s1.stage, "code-review");
});
