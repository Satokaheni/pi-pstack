// Pi quits while subagents work, or while a container run's work is still coming back to the host: the next start carries on.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { createJiti } from "jiti";
import { cores } from "../extensions/pstack/core.ts";
import type { EpicState } from "../extensions/pstack/epic.ts";
import pstack from "../extensions/pstack/index.ts";
import type { Chosen } from "../extensions/pstack/isolation.ts";
import type { CommandResult, ToolOutput } from "../extensions/pstack/mechanics.ts";
import { writeHeartbeat } from "../extensions/pstack/owners.ts";
import type { SubagentManager } from "../extensions/pstack/runner.ts";
import type { RunRecord } from "../extensions/pstack/runs.ts";
import { type PiLaunch, type Sandbox, SandboxPaused, type Tree } from "../extensions/pstack/sandbox.ts";
import { ALL_MODELS, dirs, fakePi, freshDirs, readState, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const OK: CommandResult = { code: 0, output: "ok", timedOut: false };
const runsPath = (): string => join(dirs.repo, ".pi", "pstack", "runs.json");
const records = (): RunRecord[] => (existsSync(runsPath()) ? JSON.parse(readFileSync(runsPath(), "utf8")) : []);
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The offer a session start runs in the background. */
const offered = (manager: SubagentManager) => [...cores().values()].find((c) => c.manager === manager)?.resuming;

/** A container over a fake volume. Shutting it down pauses every call still under way, as removing a container does. */
class VolumeContainer implements Sandbox {
	readonly mode = "container";
	readonly calls: string[] = [];
	readonly mainRoot = dirs.repo;
	lost = false;
	/** A finish or an export waits for this, as a long one does. */
	held: Promise<void> | undefined;
	/** What a finish says instead of applying. */
	refusal: string[] | undefined;
	private readonly starts = new Map<string, string>();
	private check(): void {
		if (this.lost) throw new SandboxPaused("the docker engine stopped answering (the sandbox is shut down)");
	}
	status(): string {
		return "isolated: docker";
	}
	async runCommand(): Promise<CommandResult> {
		this.check();
		return OK;
	}
	async git(args: string[]): Promise<ToolOutput> {
		this.check();
		return { stdout: args[0] === "rev-list" ? "1\n" : args[0] === "rev-parse" ? `${"c".repeat(40)}\n` : "", stderr: "" };
	}
	async createWorktree(_mainRoot: string, _label: string, id: string): Promise<Tree> {
		return { branch: `pstack/fix-it-${id}`, dir: `/work/trees/fix-it-${id}` };
	}
	async removeWorktree(): Promise<string | undefined> {
		return undefined;
	}
	async exportBranch(_mainRoot: string, tree: Tree, since?: string): Promise<void> {
		this.calls.push(`export ${tree.branch}${since ? " since its start" : ""}`);
		await this.held;
		this.check();
	}
	async launchPi(): Promise<PiLaunch> {
		throw new Error("FakeManager launches nothing");
	}
	async stopRun(): Promise<void> {}
	async seedEpic(): Promise<void> {}
	async syncEpic(): Promise<string[]> {
		this.check();
		return [];
	}
	toSandboxPath(hostPath: string): string {
		return hostPath;
	}
	async startInPlace(_mainRoot: string, _cwd: string, id: string): Promise<string> {
		this.starts.set(id, "a".repeat(40));
		return `/work/runs/${id}`;
	}
	async finishInPlace(_mainRoot: string, id: string): Promise<string[]> {
		this.calls.push(`finish ${id}`);
		await this.held;
		this.check();
		return this.refusal ?? [`Applied run ${id}'s changes to the checkout (1 file).`];
	}
	startOf(id: string): string | undefined {
		return this.starts.get(id);
	}
	checkoutOf(): string | undefined {
		return this.mainRoot;
	}
	adoptRun(id: string, start: string): void {
		this.calls.push(`adopt ${id}`);
		this.starts.set(id, start);
	}
	sessionFile(_mainRoot: string, runId: string): string {
		return `/work/.pstack/sessions/${runId}.jsonl`;
	}
	async sessionExists(): Promise<boolean> {
		return true;
	}
	async removeSession(_mainRoot: string, runId: string): Promise<void> {
		this.calls.push(`remove session ${runId}`);
	}
	async removeRun(runId: string): Promise<void> {
		this.calls.push(`remove run ${runId}`);
	}
	async shutdown(): Promise<void> {
		this.lost = true;
	}
}

/** A started session, in `container` when given, that records what it offers and answers Later. */
async function session(container?: VolumeContainer, sessionId = "test-session") {
	const asked: string[] = [];
	const w = setup(ALL_MODELS, OK, {
		model: "anthropic/claude-opus-5",
		ui: { select: async (title: string) => (asked.push(title), undefined) },
		deps: container ? { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker", engine: "docker" }) as Chosen } : {},
	});
	w.ctx.sessionManager.getSessionId = () => sessionId;
	await w.start();
	await offered(w.manager);
	return { ...w, asked };
}

/** Quits that session's Pi; the next session is a new Pi process, with an owner of its own. */
const quit = async (w: { emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>; ctx: unknown }) => {
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	await tick();
	delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-pstack.owner")];
};

// ---- an epic role ----

for (const place of ["plain", "container"] as const) {
	test(`quitting with an epic role running (${place}) leaves the epic as it was, and the next start offers the role`, async () => {
		const inContainer = place === "container";
		const trees = inContainer ? { worktree: "/work/trees/s1-a9", branch: "pstack/s1-a9" } : { worktree: dirs.wt, branch: "pstack/s1" };
		const isolation = (inContainer ? { isolation: "container", engine: "docker" } : {}) as Partial<EpicState>;
		const state = saveSmall({ stage: "code", base: "main", started: true, ...trees }, isolation);
		const first = await session(inContainer ? new VolumeContainer() : undefined);
		assert.match(await first.tool("task", { role: "code-writer", story: "s1", description: "code it", prompt: "p" }), /Started subagent a1 /);
		const before = readState(state.slug).stories.s1;
		assert.deepEqual(before.running, ["a1"]);
		if (!inContainer) {
			mkdirSync(join(dirs.repo, ".pi", "pstack", "sessions"), { recursive: true });
			writeFileSync(join(dirs.repo, ".pi", "pstack", "sessions", "a1.jsonl"), "{}\n");
		}
		await quit(first);
		assert.equal(records()[0].state, "cut-off");
		assert.deepEqual(readState(state.slug).stories.s1, before, "the quit is not the role's result: still running, no round and no lost run counted");

		const next = await session(inContainer ? new VolumeContainer() : undefined);
		assert.equal(next.asked.length, 1);
		assert.match(next.asked[0], /^code-writer · s1 · /);
		const after = readState(state.slug).stories.s1;
		assert.deepEqual(after.running, ["a1"]);
		assert.deepEqual(after.cutOff, ["a1"]);
		assert.equal(after.noResults, before.noResults);
		assert.equal(records()[0].state, "cut-off");
	});
}

test("an offer still under way when Pi quits dismisses and asks nothing more", async () => {
	const state = saveSmall({ stage: "code", base: "main", started: true, worktree: dirs.wt, branch: "pstack/s1" });
	const first = await session();
	await first.command("orchestrator", "off");
	await first.tool("task", { description: "look around", prompt: "p" });
	await quit(first);
	// The next Pi: its question about a1 is open, and /resume-agents waits behind it, when the user spawns a role and quits.
	const asked: string[] = [];
	let answer!: (choice: string | undefined) => void;
	const w = setup(ALL_MODELS, OK, { ui: { select: (title: string) => (asked.push(title), new Promise((resolve) => (answer = resolve))) } });
	await w.start();
	await tick();
	const again = w.command("resume-agents", "");
	assert.match(await w.tool("task", { role: "code-writer", story: "s1", description: "code it", prompt: "p" }), /Started subagent a2 /);
	await quit(w);
	answer("Dismiss");
	await again;
	assert.equal(asked.length, 1);
	assert.deepEqual(records().map((r) => [r.id, r.state]), [["a1", "cut-off"], ["a2", "cut-off"]]);
	assert.deepEqual(readState(state.slug).stories.s1.running, ["a2"]);
});

// ---- an own container run whose work was still coming back ----

const DAY = 24 * 60 * 60 * 1000;
const writeRecords = (runs: RunRecord[]): void => writeFileSync(runsPath(), JSON.stringify(runs));

/** A container session whose run a1 ended, with Pi quitting while its work was on the way: the old window reports nothing. */
async function quitWhileComingBack(task: Record<string, unknown> = {}, end: "finish" | "stop" = "finish"): Promise<string> {
	const container = new VolumeContainer();
	let release!: () => void;
	container.held = new Promise<void>((resolve) => (release = resolve));
	const w = await session(container);
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { description: "fix it", prompt: "p", ...task }), /^Started subagent a1 /);
	if (end === "finish") w.manager.finish("a1", undefined);
	else w.manager.stop("a1");
	await tick();
	const quitting = quit(w);
	release();
	await quitting;
	assert.deepEqual(w.messages, []);
	assert.equal(records()[0].bringBackPending, true);
	return records()[0].sandboxRunId ?? "";
}

for (const [end, state] of [["finish", "finished"], ["stop", "dismissed"]] as const) {
	test(`work that was coming back when Pi quit is brought back at the next start (a run that is ${state})`, async () => {
		const key = await quitWhileComingBack({}, end);
		assert.equal(records()[0].state, state);
		const container = new VolumeContainer();
		const next = await session(container);
		assert.deepEqual(container.calls, [`adopt ${key}`, `finish ${key}`]);
		assert.deepEqual(next.asked, [], "there is nothing to choose");
		assert.equal(next.messages.length, 1);
		assert.match(next.messages[0], /^Subagent a1 "fix it" \(general\) had ended when Pi quit/);
		assert.ok(next.messages[0].includes(`Applied run ${key}'s changes to the checkout (1 file).`), next.messages[0]);
		assert.equal(records()[0].state, state);
		assert.equal(records()[0].bringBackPending, undefined);
		await next.command("resume-agents", "");
		assert.equal(container.calls.length, 2, "brought back once");
	});
}

test("a worktree run's branch that was coming back when Pi quit is exported at the next start", async () => {
	await quitWhileComingBack({ worktree: true });
	const container = new VolumeContainer();
	const next = await session(container);
	assert.deepEqual(container.calls, ["export pstack/fix-it-a1"], "the whole branch: its start was in the Pi that quit");
	assert.ok(next.messages[0].includes("Branch pstack/fix-it-a1 is in the host repo."), next.messages[0]);
	assert.equal(records()[0].bringBackPending, undefined);
});

test("unfinished work waits for its own conversation, and for a container session", async () => {
	const key = await quitWhileComingBack();
	// Another conversation, 8 days later: neither brought back nor pruned.
	writeRecords(records().map((r) => ({ ...r, endedAt: Date.now() - 8 * DAY })));
	const container = new VolumeContainer();
	const other = await session(container, "another-session");
	assert.deepEqual(container.calls, []);
	assert.deepEqual(other.messages, []);
	assert.equal(records()[0].bringBackPending, true);
	// Its own conversation, opened in that window.
	await other.emit("session_start", { reason: "resume" }, { ...other.ctx, sessionManager: { ...other.ctx.sessionManager, getSessionId: () => "test-session" } });
	await offered(other.manager);
	assert.deepEqual(container.calls, [`adopt ${key}`, `finish ${key}`]);
	assert.equal(records()[0].bringBackPending, undefined);
});

test("a session on the host leaves unfinished container work for a container session", async () => {
	await quitWhileComingBack();
	const host = await session();
	assert.deepEqual(host.messages, []);
	assert.equal(records()[0].bringBackPending, true);
	await quit(host);
	const container = new VolumeContainer();
	assert.equal((await session(container)).messages.length, 1);
	assert.equal(records()[0].bringBackPending, undefined);
});

test("a bring-back that fails keeps waiting and tells the user, and /resume-agents tries it again", async () => {
	const key = await quitWhileComingBack();
	const container = new VolumeContainer();
	container.refusal = [`Could not bring run ${key}'s changes back: git fetch of its result failed: disk full. Its work is in the volume at /work/runs/${key}.`];
	const next = await session(container);
	assert.ok(next.calls.notes.some((n) => n.includes("disk full")), next.calls.notes.join("\n"));
	assert.deepEqual(next.messages, []);
	assert.equal(records()[0].bringBackPending, true);
	container.refusal = undefined;
	await next.command("resume-agents", "");
	assert.equal(next.messages.length, 1);
	assert.equal(records()[0].bringBackPending, undefined);
});

test("work that came back with conflicts is not applied a second time", async () => {
	const key = await quitWhileComingBack();
	const container = new VolumeContainer();
	container.refusal = [`Run ${key}'s changes did not apply cleanly to the checkout; git apply --3way said: conflict. The whole patch is kept at /kept.patch.`];
	const next = await session(container);
	assert.ok(next.messages[0].includes("did not apply cleanly"), next.messages[0]);
	assert.equal(records()[0].bringBackPending, undefined);
});

test("a forged record brings nothing back: its checkout, its worktree and its branch are checked first", async () => {
	await quitWhileComingBack();
	const [mine] = records();
	const { sandboxRunId: _run, sandboxStart: _start, checkout: _checkout, ...plainRun } = mine;
	const tree = { branch: "pstack/fix-it-a1", worktree: "/work/trees/fix-it-a1" };
	const forged: RunRecord[] = [
		{ ...mine, checkout: join(dirs.home, "elsewhere") },
		{ ...plainRun, ...tree, branch: "pstack/other-a7" },
		// Another run's own tree and branch.
		{ ...plainRun, branch: "pstack/other-a7", worktree: "/work/trees/other-a7" },
		{ ...plainRun, ...tree, worktree: "/work/trees/../repo.git" },
		{ ...plainRun, branch: "main", worktree: "/work/trees/main" },
	];
	for (const record of forged) {
		writeRecords([record]);
		const container = new VolumeContainer();
		const next = await session(container);
		assert.deepEqual(container.calls, [], JSON.stringify(record));
		assert.ok(next.calls.notes.some((n) => n.startsWith("Run a1's work was not brought back: ")), next.calls.notes.join("\n"));
		assert.equal(records()[0].bringBackPending, true);
		await quit(next);
	}
});

test("an unreadable runs.json brings nothing back", async () => {
	await quitWhileComingBack();
	writeFileSync(runsPath(), "[{not json");
	const container = new VolumeContainer();
	await session(container);
	assert.deepEqual(container.calls, []);
	assert.equal(readFileSync(runsPath(), "utf8"), "[{not json");
});

test("a follow-up is refused while the run's work is coming back, also after task_control clear and a /reload", async () => {
	const container = new VolumeContainer();
	let release!: () => void;
	container.held = new Promise<void>((resolve) => (release = resolve));
	const w = await session(container);
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "fix it", prompt: "p" });
	w.manager.finish("a1", undefined);
	await tick();
	const refusal = "Cannot follow up a1: a1 is still running.";
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), refusal);
	await w.tool("task_control", { action: "clear" });
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), refusal);
	// The runtime a /reload makes loads the extension's modules again.
	const reloaded = fakePi();
	const { default: again } = await createJiti(import.meta.url, { moduleCache: false }).import<{ default: typeof pstack }>("../extensions/pstack/index.ts");
	assert.notEqual(again, pstack, "a module of its own");
	again(reloaded.pi, { manager: w.manager, home: dirs.home });
	await w.emit("session_shutdown", { reason: "reload" }, w.ctx);
	await reloaded.emit("session_start", { reason: "reload" }, w.ctx);
	const said = await reloaded.tools.get("task").execute("call", { followUp: "a1", description: "", prompt: "More." }, undefined, undefined, w.ctx);
	assert.equal(said.content[0].text, refusal);
	assert.equal(w.manager.started.length, 1);
	const report = reloaded.nextMessage();
	release();
	await report;
	await w.emit("session_start", { reason: "reload" }, w.ctx);
	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), /^Sent the follow-up/);
	assert.equal(records()[0].bringBackPending, undefined, "running again");
});

// ---- dismissing a cut-off own run ----

test("dismissing an own run another window continued in between applies nothing and leaves its record", async () => {
	const container = new VolumeContainer();
	const first = await session(container);
	await first.command("orchestrator", "off");
	await first.tool("task", { description: "fix it", prompt: "p" });
	await quit(first);
	assert.equal(records()[0].state, "cut-off");
	const next = new VolumeContainer();
	// The other window is this test's own process, with a heartbeat.
	const other = { instance: "other-window", pid: process.pid };
	const w = setup(ALL_MODELS, OK, {
		ui: {
			select: async () => {
				writeHeartbeat(dirs.repo, other);
				writeRecords(records().map((r) => ({ ...r, state: "running", owner: other })));
				return "Dismiss";
			},
		},
		deps: { chooseSandbox: async () => ({ sandbox: next, status: "isolated: docker", engine: "docker" }) as Chosen },
	});
	await w.start();
	await offered(w.manager);
	assert.deepEqual(next.calls, []);
	assert.equal(records()[0].state, "running");
	assert.deepEqual(records()[0].owner, other);
	assert.ok(w.calls.notes.some((n) => /a1/.test(n) && /another Pi window/.test(n)), w.calls.notes.join("\n"));
});

test("Pi quitting while a dismissed run's work comes back leaves it for the next start", async () => {
	const first = await session(new VolumeContainer());
	await first.command("orchestrator", "off");
	await first.tool("task", { description: "fix it", prompt: "p" });
	const key = records()[0].sandboxRunId;
	await quit(first);
	const container = new VolumeContainer();
	let release!: () => void;
	container.held = new Promise<void>((resolve) => (release = resolve));
	const w = setup(ALL_MODELS, OK, { ui: { select: async () => "Dismiss" }, deps: { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker", engine: "docker" }) as Chosen } });
	await w.start();
	const offer = offered(w.manager);
	await tick();
	assert.deepEqual(container.calls, [`adopt ${key}`, `finish ${key}`]);
	const quitting = quit(w);
	release();
	await Promise.all([quitting, offer]);
	assert.equal(records()[0].state, "dismissed");
	assert.equal(records()[0].bringBackPending, true);
	const last = new VolumeContainer();
	assert.equal((await session(last)).messages.length, 1);
	assert.deepEqual(last.calls, [`adopt ${key}`, `finish ${key}`]);
	assert.equal(records()[0].bringBackPending, undefined);
});
