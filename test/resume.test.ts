// After a restart: which cut-off subagents are offered, what continue, dismiss and later do, and the run record's journal.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { cores, processOwner } from "../extensions/pstack/core.ts";
import type { Owner } from "../extensions/pstack/owners.ts";
import { askResume, choicesFor, offerable, recordJournal, restartNote, Resume } from "../extensions/pstack/resume.ts";
import { childEnv, SubagentManager } from "../extensions/pstack/runner.ts";
import { type PiLaunch, PlainSandbox, type Sandbox } from "../extensions/pstack/sandbox.ts";
import type { RunRecord } from "../extensions/pstack/runs.ts";
import { ALL_MODELS, dirs, type FakeManager, freshDirs, readState, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

/** A window that is gone: no heartbeat file, and a pid no process has. */
const DEAD: Owner = { instance: "gone", pid: 2_000_000_000 };
const LIVE: Owner = { instance: "here", pid: 1 };
const alive = (o: Owner) => o.instance === LIVE.instance;
const HOUR = 60 * 60 * 1000;

const sessionPath = (id: string): string => join(dirs.repo, ".pi", "pstack", "sessions", `${id}.jsonl`);
const runsPath = (): string => join(dirs.repo, ".pi", "pstack", "runs.json");

function record(over: Partial<RunRecord> & { id: string }): RunRecord {
	return {
		kind: "own",
		label: "look around",
		agent: "general",
		readonly: false,
		readonlyHelper: false,
		background: true,
		cwd: dirs.repo,
		sessionFile: sessionPath(over.id),
		owner: DEAD,
		state: "running",
		startedAt: Date.now() - 2 * HOUR,
		lastActivity: Date.now() - 2 * HOUR,
		lastTool: "$ npm test",
		origin: "test-session",
		...over,
	};
}

function writeRuns(runs: RunRecord[]): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(runsPath(), JSON.stringify(runs));
}

const readRuns = (): RunRecord[] => (existsSync(runsPath()) ? JSON.parse(readFileSync(runsPath(), "utf8")) : []);
const recordOf = (id: string): RunRecord | undefined => readRuns().find((r) => r.id === id);

/** The saved session Pi would have written. */
function saveSession(id: string): void {
	mkdirSync(join(dirs.repo, ".pi", "pstack", "sessions"), { recursive: true });
	writeFileSync(sessionPath(id), '{"type":"session","id":"x"}\n');
}

/** Waits for the offer the session start runs in the background. */
async function offered(manager: SubagentManager): Promise<void> {
	const core = [...cores().values()].find((c) => c.manager === manager);
	await core?.resuming;
}

/** A role run of the small epic's story s1, cut off at its step. */
const roleRecord = (slug: string, over: Partial<RunRecord> & { id: string }): RunRecord =>
	record({ kind: "role", agent: "code-writer", label: "code", epic: slug, story: "s1", stage: "code", cwd: dirs.wt, worktree: dirs.wt, branch: "pstack/s1", origin: undefined, ...over });

// ---- what is offered ----

test("offerable lists an own run only in the conversation that started it", () => {
	const runs = [
		record({ id: "a1", origin: "conv-1" }),
		record({ id: "a2", origin: "conv-2" }),
		record({ id: "a3", origin: "conv-1", state: "finished" }),
		record({ id: "a4", origin: "conv-1", owner: LIVE }),
		record({ id: "a5", origin: "conv-1", state: "cut-off", owner: LIVE }),
	];
	const ids = (sessionId: string) => offerable(runs, { sessionId, ownsEpic: true }, alive).map((r) => r.id);
	assert.deepEqual(ids("conv-1"), ["a1", "a5"], "cut off (a dead owner, or marked), and started here; not finished, not a live window's");
	assert.deepEqual(ids("conv-2"), ["a2"]);
	assert.deepEqual(ids("conv-3"), []);
});

test("offerable lists epic roles only in the window that owns the epic", () => {
	const runs = [
		record({ id: "a1", kind: "role", epic: "e1", origin: undefined }),
		record({ id: "a2", kind: "role", epic: "e2", origin: undefined }),
		record({ id: "a3", kind: "duck", epic: "e1", origin: undefined }),
	];
	const ids = (view: { epicSlug?: string; ownsEpic: boolean }) => offerable(runs, { sessionId: "conv-1", ...view }, alive).map((r) => r.id);
	assert.deepEqual(ids({ epicSlug: "e1", ownsEpic: true }), ["a1"], "the active epic's role; a duck is never offered");
	assert.deepEqual(ids({ epicSlug: "e1", ownsEpic: false }), [], "another window drives the epic");
	assert.deepEqual(ids({ ownsEpic: true }), [], "no active epic");
});

test("a role whose story has moved past its step is offered dismiss and later only", () => {
	const state = saveSmall({ stage: "code-review" });
	const role = roleRecord(state.slug, { id: "a3" });
	assert.deepEqual(choicesFor(role, state), ["dismiss", "later"]);
	assert.deepEqual(choicesFor({ ...role, stage: "code-review" }, state), ["continue", "dismiss", "later"]);
	assert.deepEqual(choicesFor(record({ id: "a4" }), state), ["continue", "dismiss", "later"]);
});

test("askResume asks once per run with its agent, story or label, age and last tool; Esc is later", async () => {
	const asked: { title: string; options: string[] }[] = [];
	const answers = ["Continue", undefined, "Dismiss"];
	const ui = {
		select: async (title: string, options: string[]) => {
			asked.push({ title, options });
			return answers.shift();
		},
	};
	const now = Date.now();
	const runs = [
		record({ id: "a1", agent: "code-writer", story: "s1", lastActivity: now - 2 * HOUR }),
		record({ id: "a2", label: "find the retry code", lastActivity: now - 5 * 60_000, lastTool: "grep retry" }),
		record({ id: "a3", lastTool: undefined }),
	];
	const choices = await askResume(ui as never, runs, (r) => (r.id === "a3" ? ["dismiss", "later"] : ["continue", "dismiss", "later"]), now);
	assert.deepEqual([...choices], [["a1", "continue"], ["a2", "later"], ["a3", "dismiss"]]);
	assert.equal(asked[0].title, "code-writer · s1 · 2h00m ago · last: $ npm test");
	assert.equal(asked[1].title, "general · find the retry code · 5m00s ago · last: grep retry");
	assert.deepEqual(asked[0].options, ["Continue", "Dismiss", "Later"]);
	assert.deepEqual(asked[2].options, ["Dismiss", "Later"]);
});

test("the restart note names the time and the worktree", () => {
	assert.equal(
		restartNote(Date.UTC(2026, 11, 14, 9, 5), "/w/s1"),
		"You were interrupted by a restart at 2026-12-14 09:05 UTC. Your earlier work is in this conversation and in /w/s1. Check `git status` there before you continue, then carry on.",
	);
});

// ---- the journal ----

test("the journal records a run's start, its activity and its end: done is finished, stopped is dismissed, quit is cut off", () => {
	const known = () => new Set(["general"]);
	const me: Owner = { instance: "me", pid: process.pid };
	const journal = recordJournal(dirs.repo, me, known, () => 5_000);
	const run = { id: "a1", label: "l", agent: "general", cwd: dirs.repo, background: true, startedAt: 1_000, activity: "read f.ts" } as never;
	const options = { readonly: true, background: true, env: { PSTACK_READONLY_HELPER: "1" }, sessionFile: sessionPath("a1"), record: { kind: "own", origin: "conv-1" } } as never;
	journal.started(run, options);
	assert.deepEqual(recordOf("a1"), {
		id: "a1",
		kind: "own",
		label: "l",
		agent: "general",
		readonly: true,
		readonlyHelper: true,
		background: true,
		cwd: dirs.repo,
		origin: "conv-1",
		sessionFile: sessionPath("a1"),
		owner: me,
		state: "running",
		startedAt: 1_000,
		lastActivity: 5_000,
	});
	journal.activity(run);
	assert.equal(recordOf("a1")?.lastTool, "read f.ts");
	for (const [endReason, state] of [["done", "finished"], ["failed", "finished"], ["stopped", "dismissed"], ["quit", "cut-off"]]) {
		journal.ended({ ...(run as object), endReason, endedAt: 9_000 } as never);
		assert.equal(recordOf("a1")?.state, state, endReason);
		assert.equal(recordOf("a1")?.endedAt, 9_000);
	}
});

// ---- at session start ----

test("session start seeds ids so a new run never reuses a recorded id", async () => {
	saveSmall({ stage: "code", running: ["a12"] });
	writeRuns([record({ id: "a7", state: "finished", endedAt: Date.now() })]);
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => "Later" } });
	await w.start();
	await offered(w.manager);
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "look", prompt: "p" }), /^Started subagent a13 /);
});

test("a cut-off duck is dismissed at startup with no prompt", async () => {
	writeRuns([record({ id: "a5", kind: "duck", agent: "rubber-duck-openai", origin: undefined })]);
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), "Continue") } });
	await w.start();
	await offered(w.manager);
	assert.deepEqual(asked, []);
	assert.equal(recordOf("a5")?.state, "dismissed");
	assert.equal(w.manager.started.length, 0);
});

test("continue reuses the id, the session file, the model and the step's environment, and no continued run gets credentials", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3", model: "anthropic/claude-sonnet-5", thinking: "high", lastActivity: Date.UTC(2026, 11, 14, 8, 0) })]);
	saveSession("a3");
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => "Continue" } });
	await w.start();
	await offered(w.manager);
	assert.equal(w.manager.started.length, 1);
	const [options] = w.manager.started;
	assert.equal(w.manager.runs[0].id, "a3");
	assert.equal(options.sessionFile, sessionPath("a3"));
	assert.equal(options.model, "anthropic/claude-sonnet-5");
	assert.equal(options.thinking, "high");
	assert.equal(options.cwd, dirs.wt);
	assert.equal(
		options.continueNote,
		`You were interrupted by a restart at 2026-12-14 08:00 UTC. Your earlier work is in this conversation and in ${dirs.wt}. Check \`git status\` there before you continue, then carry on.`,
	);
	assert.deepEqual(options.env, { PSTACK_ROLE: "code-writer", PSTACK_STAGE: "code", PSTACK_RESULT: "code", PSTACK_STORY: "s1" });
	assert.match(options.agentPrompt ?? "", /Code Writer/i);
	assert.deepEqual(options.record, { kind: "role", epic: state.slug, story: "s1", stage: "code" });
	const env = childEnv("a3", options, { GH_TOKEN: "ghp_secret", GITHUB_TOKEN: "ghp_secret", PATH: "/bin" }, join(dirs.home, "gh"));
	assert.equal(env.GH_TOKEN, undefined);
	assert.equal(env.GITHUB_TOKEN, undefined);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, ["a3"]);
	assert.equal(saved.cutOff, undefined, "the story no longer waits on a choice");
	assert.deepEqual(recordOf("a3")?.owner, processOwner());
	assert.equal(recordOf("a3")?.state, "running");
});

test("continue with a missing session file refuses with the reason and starts nothing", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	const asked: { title: string; options: string[] }[] = [];
	const w = setup(ALL_MODELS, undefined, {
		ui: { select: async (title: string, options: string[]) => (asked.push({ title, options }), asked.length === 1 ? "Continue" : undefined) },
	});
	await w.start();
	await offered(w.manager);
	assert.equal(w.manager.started.length, 0);
	assert.equal(asked.length, 2);
	assert.equal(asked[1].title, `Cannot continue a3: its saved session ${sessionPath("a3")} is gone.`);
	assert.deepEqual(asked[1].options, ["Dismiss", "Later"]);
	assert.equal(recordOf("a3")?.state, "running", "left cut off, under its dead owner");
	assert.deepEqual(readState(state.slug).stories.s1.cutOff, ["a3"]);
});

test("with no UI, a cut-off epic role is dismissed and the story can respawn; an own run stays cut off", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" }), record({ id: "a4" })]);
	saveSession("a3");
	saveSession("a4");
	const w = setup(ALL_MODELS, undefined, { hasUI: false });
	await w.start();
	await offered(w.manager);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, []);
	assert.equal(saved.cutOff, undefined);
	assert.equal(recordOf("a3")?.state, "dismissed");
	assert.equal(recordOf("a4")?.state, "running", "still cut off, for its conversation to offer with a UI");
	assert.equal(w.manager.started.length, 0);
	const spawned = w.tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(w.manager.started.length, 1, "the story's step spawns again");
	w.manager.finish(w.manager.runs[0].id, undefined);
	await spawned;
});

test("after later, the story waits and /resume-agents offers the run again", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), undefined) } });
	await w.start();
	await offered(w.manager);
	assert.equal(asked.length, 1);
	assert.match(await w.tool("task", { role: "code-writer", story: "s1", description: "code", prompt: "p" }), /waiting on your choice for the cut-off code-writer on s1: run \/resume-agents/);
	assert.equal(w.manager.started.length, 0);
	await w.command("resume-agents", "");
	assert.equal(asked.length, 2);
	assert.match(asked[1], /^code-writer · s1 · /);
});

test("Pi quitting mid-refresh leaves one cut-off record, offered once, and continuing it starts one process", async () => {
	// The first Pi: a run whose refresh stop is in flight when Pi quits.
	let release!: () => void;
	const hold = new Promise<void>((resolve) => (release = resolve));
	let launches = 0;
	// The run reaches its safe break (a turn that ran tools) once the test has marked it for a refresh.
	const gate = join(dirs.home, "gate");
	const sandbox = {
		mode: "plain",
		launchPi: async (_id: string, _files: unknown, _cwd: string, env: NodeJS.ProcessEnv): Promise<PiLaunch> => {
			launches++;
			const turn = JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [{ role: "toolResult", toolCallId: "t1" }] });
			const source = `const fs = require("fs"); const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) { clearInterval(wait); process.stdout.write(${JSON.stringify(`${turn}\n`)}); setInterval(() => {}, 1000); } }, 10);`;
			return { command: process.execPath, args: ["-e", source], cwd: ".", env: { ...process.env, ...env }, cleanup: () => {} };
		},
		stopRun: async (_id: string, pid: number | undefined, exited?: () => boolean) => {
			try {
				if (pid !== undefined && !exited?.()) process.kill(pid);
			} catch {
				// Gone already; a sandbox's stop never rejects.
			}
			await hold;
		},
	} as unknown as Sandbox;
	const first = new SubagentManager(() => {}, recordJournal(dirs.repo, DEAD, () => new Set(["general"])));
	const run = first.start("a1", {
		label: "look around",
		agent: "general",
		prompt: "p",
		cwd: dirs.repo,
		readonly: false,
		background: true,
		depth: 0,
		sandbox,
		sessionFile: sessionPath("a1"),
		record: { kind: "own", origin: "test-session" },
	});
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(first.refreshAll("refresh"), 1);
	writeFileSync(gate, "");
	const deadline = Date.now() + 5000;
	while (launches < 1 || !(first as unknown as { refreshing: Map<string, unknown> }).refreshing.has("a1")) {
		if (Date.now() > deadline) throw new Error("the refresh stop never started");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	first.stopAll("quit");
	release();
	await run.done;
	assert.equal(launches, 1, "the quit stopped the relaunch");
	assert.equal(readRuns().length, 1);
	assert.equal(recordOf("a1")?.state, "cut-off");

	// The next Pi offers it once; continuing it starts one process.
	saveSession("a1");
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), "Continue") } });
	await w.start();
	await offered(w.manager);
	assert.equal(asked.length, 1);
	assert.equal(w.manager.started.length, 1);
	assert.equal(w.manager.started[0].sessionFile, sessionPath("a1"));
	assert.match(w.manager.started[0].continueNote ?? "", /^You were interrupted by a restart at /);
	assert.equal(readRuns().length, 1);
	assert.equal(recordOf("a1")?.state, "running");
	await w.command("resume-agents", "");
	assert.equal(asked.length, 1, "a continued run is not offered again");
});

test("a found core offers only that conversation's own runs on /resume, and nothing on /reload", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), undefined) } });
	await w.start();
	await offered(w.manager);
	// Another conversation's run and a role, cut off by an earlier Pi: written after this one started.
	writeRuns([roleRecord(state.slug, { id: "a3" }), record({ id: "a4", origin: "conv-2", label: "the other one" })]);
	await w.emit("session_start", { reason: "reload" }, w.ctx);
	await offered(w.manager);
	assert.deepEqual(asked, []);
	await w.emit("session_start", { reason: "resume" }, { ...w.ctx, sessionManager: { ...w.ctx.sessionManager, getSessionId: () => "conv-2" } });
	await offered(w.manager);
	assert.equal(asked.length, 1);
	assert.match(asked[0], /^general · the other one · /);
});

test("a cut-off role whose story is not in the epic is dismissed with a warning", async () => {
	const state = saveSmall({ stage: "code" });
	writeRuns([roleRecord(state.slug, { id: "a3", story: "s9" })]);
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), undefined) } });
	await w.start();
	await offered(w.manager);
	assert.deepEqual(asked, []);
	assert.equal(recordOf("a3")?.state, "dismissed");
	assert.ok(w.calls.notes.some((n) => /a3/.test(n) && /s9/.test(n)), w.calls.notes.join("\n"));
});

test("dismissing a cut-off role frees its step and tells the orchestrator", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => "Dismiss" } });
	const message = w.nextMessage();
	await w.start();
	await offered(w.manager);
	assert.match(await message, /a3/);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, []);
	assert.equal(saved.cutOff, undefined);
	assert.equal(recordOf("a3")?.state, "dismissed");
	assert.equal(typeof recordOf("a3")?.endedAt, "number");
});

test("the task tool's own runs are journaled through the manager", async () => {
	const w = setup();
	await w.start();
	await offered(w.manager);
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "look around", prompt: "p" });
	assert.equal(recordOf("a1")?.state, "running");
	assert.equal(recordOf("a1")?.origin, "test-session");
	w.manager.finish("a1", undefined);
	assert.equal(recordOf("a1")?.state, "finished");
	await w.tool("task", { description: "again", prompt: "p" });
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	assert.equal(recordOf("a2")?.state, "cut-off", "a quit cuts the run off");
	void (w.manager as FakeManager);
});

// ---- a record or roles that cannot be read: nothing is dismissed ----

test("a malformed role file at startup keeps the cut-off role waiting, and once it is fixed /resume-agents offers it", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const broken = join(dirs.repo, ".pi", "pstack", "agents", "broken.md");
	mkdirSync(dirname(broken), { recursive: true });
	writeFileSync(broken, "---\nkind: author\n---\nno name\n");
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), undefined) } });
	await w.start();
	await offered(w.manager);
	assert.deepEqual(asked, []);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, ["a3"]);
	assert.deepEqual(saved.cutOff, ["a3"], "the story waits on the user's choice");
	assert.equal(recordOf("a3")?.state, "running", "the record is untouched");
	assert.ok(w.calls.notes.some((n) => n.includes("broken.md")), w.calls.notes.join("\n"));
	rmSync(broken);
	await w.command("resume-agents", "");
	assert.equal(asked.length, 1);
	assert.match(asked[0], /^code-writer · s1 · /);
	assert.equal(recordOf("a3")?.state, "running");
});

test("an unreadable runs.json keeps the cut-off role waiting and is left as it is", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	mkdirSync(dirname(runsPath()), { recursive: true });
	writeFileSync(runsPath(), "[{not json");
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), undefined) } });
	await w.start();
	await offered(w.manager);
	assert.deepEqual(asked, []);
	assert.deepEqual(readState(state.slug).stories.s1.cutOff, ["a3"]);
	assert.equal(readFileSync(runsPath(), "utf8"), "[{not json");
	assert.ok(w.calls.notes.some((n) => n.includes("runs.json")), w.calls.notes.join("\n"));
	// Readable again, but with no record of a3: it cannot be continued, so the story stops waiting on it.
	writeRuns([]);
	await w.command("resume-agents", "");
	assert.deepEqual(asked, []);
	assert.equal(readState(state.slug).stories.s1.cutOff, undefined);
	assert.ok(w.calls.notes.some((n) => /a3/.test(n) && /no record/.test(n)), w.calls.notes.join("\n"));
});

test("when the epic cannot be saved after a continue starts, the run is stopped and stays cut off, to be offered again", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const asked: string[] = [];
	const answers = ["Continue", "Later", undefined];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), answers.shift()) } });
	const file = join(dirs.repo, ".pi", "pstack", "epics", state.slug, "state.json");
	const kept = readFileSync(file, "utf8");
	const start = w.manager.start.bind(w.manager);
	w.manager.start = (id, options) => {
		// state.json becomes a folder: the save after the start fails.
		rmSync(file);
		mkdirSync(file);
		return start(id, options);
	};
	await w.start();
	await offered(w.manager);
	assert.equal(w.manager.started.length, 1);
	assert.equal(recordOf("a3")?.state, "cut-off", "stopped as a quit, not dismissed");
	assert.match(asked[1] ?? "", /^Cannot continue a3: /);
	rmSync(file, { recursive: true });
	writeFileSync(file, kept);
	w.manager.start = start;
	await w.command("resume-agents", "");
	assert.equal(asked.length, 3);
	assert.match(asked[2], /^code-writer · s1 · /);
});

test("markDismissed leaves a record another window has claimed", () => {
	writeRuns([record({ id: "a1", owner: LIVE }), record({ id: "a2" }), record({ id: "a3", state: "cut-off", owner: LIVE })]);
	const resume = new Resume({ mainRoot: dirs.repo, owner: LIVE, knownAgents: () => new Set(["general"]), alive, log: () => {} } as never);
	resume.markDismissed(["a1", "a2", "a3"]);
	assert.equal(recordOf("a1")?.state, "running", "a live window's run");
	assert.equal(recordOf("a2")?.state, "dismissed");
	assert.equal(recordOf("a3")?.state, "dismissed");
});

// ---- a continue that fails after the claim ----

for (const kind of ["role", "own"] as const) {
	test(`a continue whose start throws puts the record back to cut off, and dismiss works on it (${kind})`, async () => {
		const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: kind === "role" ? ["a3"] : [] });
		writeRuns([kind === "role" ? roleRecord(state.slug, { id: "a3" }) : record({ id: "a3" })]);
		saveSession("a3");
		const asked: string[] = [];
		const answers = ["Continue", "Later", "Continue", "Dismiss"];
		const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), answers.shift()) } });
		w.manager.start = () => {
			throw new Error("no process could be made");
		};
		await w.start();
		await offered(w.manager);
		assert.equal(asked[1], "Cannot continue a3: no process could be made.");
		assert.equal(recordOf("a3")?.state, "cut-off");
		await w.command("resume-agents", "");
		assert.equal(asked.length, 4, "offered again in the same window");
		assert.equal(recordOf("a3")?.state, "dismissed");
		if (kind === "role") assert.deepEqual(readState(state.slug).stories.s1.running, []);
	});
}

test("a role whose brief cannot be built is refused before its record is claimed", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), asked.length === 1 ? "Continue" : undefined) } });
	await w.start();
	const { orchestrator } = [...cores().values()].find((c) => c.manager === w.manager) as unknown as { orchestrator: { roleBrief: () => never } };
	orchestrator.roleBrief = () => {
		throw new Error("no prompt file");
	};
	await offered(w.manager);
	assert.equal(asked[1], "Cannot continue a3: no prompt file.");
	assert.equal(w.manager.started.length, 0);
	assert.deepEqual(recordOf("a3")?.owner, DEAD, "never claimed");
});

test("a run whose epic could not be saved has its record cut off before the user is asked again", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const file = join(dirs.repo, ".pi", "pstack", "epics", state.slug, "state.json");
	const states: (string | undefined)[] = [];
	const answers = ["Continue", "Later"];
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => (states.push(recordOf("a3")?.state), answers.shift()) } });
	const start = w.manager.start.bind(w.manager);
	const stop = w.manager.stop.bind(w.manager);
	w.manager.start = (id, options) => {
		rmSync(file);
		mkdirSync(file);
		return start(id, options);
	};
	// A real process takes a moment to exit; only then does the journal record its end.
	w.manager.stop = (id, reason) => (setTimeout(() => stop(id, reason), 30), true);
	await w.start();
	await offered(w.manager);
	assert.deepEqual(states, ["running", "cut-off"]);
});

// ---- an epic whose state.json cannot be read ----

test("a cut-off role whose epic's state.json cannot be read is neither dismissed nor offered, and is offered once it can be", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3" })]);
	saveSession("a3");
	const file = join(dirs.repo, ".pi", "pstack", "epics", state.slug, "state.json");
	const kept = readFileSync(file, "utf8");
	writeFileSync(file, "{not json");
	const asked: string[] = [];
	const ui = { select: async (title: string) => (asked.push(title), undefined) };
	const w = setup(ALL_MODELS, undefined, { ui });
	await w.start();
	await offered(w.manager);
	assert.deepEqual(asked, []);
	assert.equal(recordOf("a3")?.state, "running");
	// Repaired by hand: this window has not read it yet, and dismisses nothing for that.
	writeFileSync(file, kept);
	await w.command("resume-agents", "");
	assert.equal(recordOf("a3")?.state, "running");
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	const next = setup(ALL_MODELS, undefined, { ui });
	await next.start();
	await offered(next.manager);
	assert.equal(asked.length, 1);
	assert.match(asked[0], /^code-writer · s1 · /);
});

// ---- where a continued role works ----

test("a container role is not continued on the host, nor a host role in a container", async () => {
	const container = { mode: "container", mainRoot: dirs.repo, status: () => "isolated: docker", sessionFile: (_r: string, id: string) => `/work/.pstack/sessions/${id}.jsonl`, sessionExists: async () => true, git: async () => ({ stdout: ".git", stderr: "" }), seedEpic: async () => {}, syncEpic: async () => [], shutdown: async () => {} } as unknown as Sandbox;
	const cases = [
		{ over: { sessionFile: "/work/.pstack/sessions/a3.jsonl" }, epic: {}, deps: {}, why: "it ran in a container, and this session runs agents on the host" },
		{ over: {}, epic: { isolation: "container", engine: "docker" }, deps: { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker", engine: "docker" }) }, why: "it ran on the host, and this session runs agents in a container" },
	] as const;
	for (const { over, epic, deps, why } of cases) {
		const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] }, epic as never);
		writeRuns([roleRecord(state.slug, { id: "a3", ...over })]);
		saveSession("a3");
		const asked: string[] = [];
		const w = setup(ALL_MODELS, undefined, { deps: deps as never, ui: { select: async (title: string) => (asked.push(title), asked.length === 1 ? "Continue" : undefined) } });
		await w.start();
		await offered(w.manager);
		assert.equal(asked[1], `Cannot continue a3: ${why}.`);
		assert.equal(w.manager.started.length, 0);
		assert.deepEqual(recordOf("a3")?.owner, DEAD);
		await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	}
});

test("a story role continues in its story's own worktree, whatever its record says", async () => {
	const elsewhere = join(dirs.home, "elsewhere");
	mkdirSync(elsewhere);
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	writeRuns([roleRecord(state.slug, { id: "a3", cwd: elsewhere, worktree: elsewhere, branch: "main" })]);
	saveSession("a3");
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => "Continue" } });
	await w.start();
	await offered(w.manager);
	const [options] = w.manager.started;
	assert.equal(options.cwd, dirs.wt);
	assert.deepEqual(options.worktree, { branch: "pstack/s1", dir: dirs.wt });
	assert.ok(options.continueNote?.includes(dirs.wt) && !options.continueNote.includes(elsewhere), options.continueNote);
});

test("an epic-level role continues only in a folder of this repo", async () => {
	const elsewhere = join(dirs.home, "elsewhere");
	mkdirSync(elsewhere);
	for (const [cwd, starts] of [[elsewhere, 0], [`${dirs.repo}-other`, 0], [dirs.repo, 1]] as const) {
		mkdirSync(cwd, { recursive: true });
		const state = saveSmall({ stage: "done", prUrl: "https://github.com/o/r/pull/9" }, { phase: "curate", running: ["a3"] });
		writeRuns([record({ id: "a3", kind: "role", agent: "curator", epic: state.slug, stage: "curator", cwd, origin: undefined })]);
		saveSession("a3");
		const asked: string[] = [];
		const w = setup(ALL_MODELS, undefined, { ui: { select: async (title: string) => (asked.push(title), asked.length === 1 ? "Continue" : undefined) } });
		await w.start();
		await offered(w.manager);
		assert.equal(w.manager.started.length, starts, asked.join("\n"));
		if (starts === 0) assert.equal(asked[1], "Cannot continue a3: its recorded folder is not in a worktree of this repo.");
		else assert.equal(w.manager.started[0].cwd, dirs.repo);
		await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	}
});

// ---- the offer itself ----

test("the startup offer is for the conversation open when it is made, and asks once", async () => {
	writeRuns([record({ id: "a1", label: "the first one" }), record({ id: "a2", origin: "conv-2", label: "the other one" })]);
	let chosen!: () => void;
	const choosing = new Promise<void>((resolve) => (chosen = resolve));
	const asked: string[] = [];
	const w = setup(ALL_MODELS, undefined, {
		deps: { chooseSandbox: async (o) => (await choosing, { sandbox: new PlainSandbox(o.deps), status: "not isolated" }) },
		ui: { select: async (title: string) => (asked.push(title), undefined) },
	});
	await w.start();
	// The user opens another conversation while the sandbox is still being chosen.
	await w.emit("session_shutdown", { reason: "resume" }, w.ctx);
	await w.emit("session_start", { reason: "resume" }, { ...w.ctx, sessionManager: { ...w.ctx.sessionManager, getSessionId: () => "conv-2" } });
	chosen();
	await offered(w.manager);
	assert.equal(asked.length, 1, asked.join("\n"));
	assert.match(asked[0], /^general · the other one · /);
});

test("/resume-agents says that the offer failed, not that there is nothing to offer", async () => {
	const w = setup(ALL_MODELS, undefined, { ui: { select: async () => Promise.reject(new Error("the box broke")) } });
	await w.start();
	await offered(w.manager);
	writeRuns([record({ id: "a1" })]);
	await w.command("resume-agents", "");
	assert.ok(w.calls.notes.some((n) => n.startsWith("pstack could not offer the cut-off subagents: the box broke")), w.calls.notes.join("\n"));
	assert.ok(!w.calls.notes.some((n) => n.includes("no cut-off subagents to offer")), w.calls.notes.join("\n"));
	assert.equal(recordOf("a1")?.state, "running");
});
