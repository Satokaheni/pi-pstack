// Follow-up messages to a finished subagent: the main session sends one through `task` with `followUp`, and the run
// continues its saved conversation under the same id; its answer comes back as a background report.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { cores } from "../extensions/pstack/core.ts";
import type { Chosen } from "../extensions/pstack/isolation.ts";
import type { CommandResult, ToolOutput } from "../extensions/pstack/mechanics.ts";
import type { Owner } from "../extensions/pstack/owners.ts";
import { canFollowUp } from "../extensions/pstack/resume.ts";
import { claimFollowUp, type RunRecord } from "../extensions/pstack/runs.ts";
import type { PiLaunch, Sandbox, Tree } from "../extensions/pstack/sandbox.ts";
import { ALL_MODELS, dirs, freshDirs, removeDirs, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const OK: CommandResult = { code: 0, output: "ok", timedOut: false };
const ME: Owner = { instance: "here", pid: process.pid };
const KNOWN = new Set(["general"]);
const sessionPath = (id: string): string => join(dirs.repo, ".pi", "pstack", "sessions", `${id}.jsonl`);
const runsPath = (): string => join(dirs.repo, ".pi", "pstack", "runs.json");
const records = (): RunRecord[] => (existsSync(runsPath()) ? JSON.parse(readFileSync(runsPath(), "utf8")) : []);
const writeRecords = (runs: RunRecord[]): void => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(runsPath(), JSON.stringify(runs));
};
/** The saved conversation Pi would have written; FakeManager starts no Pi. */
const saveSession = (id: string): void => {
	mkdirSync(join(dirs.repo, ".pi", "pstack", "sessions"), { recursive: true });
	writeFileSync(sessionPath(id), "{}\n");
};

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
		owner: ME,
		state: "finished",
		startedAt: Date.now() - 60_000,
		endedAt: Date.now() - 30_000,
		lastActivity: Date.now() - 30_000,
		origin: "test-session",
		...over,
	};
}

/** A main session whose first own run a1 has finished and left its saved conversation. */
async function finishedRun(options: Parameters<typeof setup>[2] = {}, task: Record<string, unknown> = { description: "look around", prompt: "list files" }) {
	const w = setup(ALL_MODELS, OK, options);
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	assert.match(await w.tool("task", task), /^Started subagent a1 /);
	const report = w.nextMessage();
	w.manager.finish("a1", undefined);
	await report;
	saveSession("a1");
	return w;
}

test("a follow-up continues the finished run with the same id and the message as its only prompt", async () => {
	const w = await finishedRun();
	const first = w.manager.started[0];
	assert.equal(records()[0].state, "finished");
	writeRecords(records().map((r) => ({ ...r, lastActivity: 1 })));

	const text = await w.tool("task", { followUp: "a1", description: "", prompt: "Now count them." });
	assert.equal(text, 'Sent the follow-up to subagent a1 "look around". Its answer arrives as a message when it finishes.');
	assert.equal(w.manager.started.length, 2);
	const options = w.manager.started[1];
	assert.equal(options.continueNote, "Now count them.");
	assert.equal(options.prompt, "");
	assert.equal(options.sessionFile, sessionPath("a1"));
	assert.equal(options.sessionFile, first.sessionFile);
	assert.equal(options.label, "look around", "an empty description keeps the earlier one");
	assert.equal(options.background, true);
	// The run as the task tool started it: a read-only helper in orchestrator mode stays one.
	assert.equal(options.readonly, first.readonly);
	assert.deepEqual(options.env, first.env);
	assert.deepEqual(options.record, { kind: "own", origin: "test-session" });

	// One row per id: the dashboard and get(id) show the follow-up, not the finished run beside it.
	assert.equal(w.manager.runs.filter((r) => r.id === "a1").length, 1);
	assert.equal(w.manager.runs.length, 1);
	assert.equal(w.manager.get("a1")?.status, "running");

	// finished → running → finished, with lastActivity as for any run.
	const running = records()[0];
	assert.equal(running.state, "running");
	assert.ok(running.lastActivity > 1, "lastActivity moved");
	assert.equal(running.endedAt, undefined);
	w.manager.finish("a1", undefined);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(records()[0].state, "finished");
	assert.equal(records().length, 1);
});

test("the answer comes back as a background report like a new task", async () => {
	const w = await finishedRun();
	await w.tool("task", { followUp: "a1", description: "count them", prompt: "Now count them." });
	assert.equal(w.manager.started[1].label, "count them", "a description names the follow-up");
	const report = w.nextMessage();
	w.manager.finish("a1", undefined);
	const text = await report;
	assert.match(text, /^Subagent a1 "count them" \(general\) is done after /);
	assert.ok(text.endsWith("Report:\ndone"), text);
});

test("a follow-up's description falls back to the earlier one, or to follow-up to <id>", async () => {
	const w = await finishedRun();
	await w.tool("task", { followUp: "a1", description: "   ", prompt: "More." });
	assert.equal(w.manager.started[1].label, "look around");
	w.manager.finish("a1", undefined);
	await new Promise((resolve) => setImmediate(resolve));
	writeRecords(records().map((r) => ({ ...r, label: "" })));
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), 'Sent the follow-up to subagent a1 "follow-up to a1". Its answer arrives as a message when it finishes.');
	assert.equal(w.manager.started[2].label, "follow-up to a1");
});

test("canFollowUp refuses each case with its exact reason", () => {
	const alive = (o: Owner) => o.instance === ME.instance;
	assert.equal(canFollowUp(record({ id: "a1" }), "test-session"), undefined);
	assert.equal(canFollowUp(undefined, "test-session", "a9"), "no run a9");
	assert.equal(canFollowUp(record({ id: "a1", origin: "other" }), "test-session"), "a1 belongs to another conversation");
	assert.equal(canFollowUp(record({ id: "a1", origin: undefined }), "test-session"), "a1 belongs to another conversation");
	assert.equal(canFollowUp(record({ id: "a1", kind: "role", origin: undefined, epic: "e" }), "test-session"), "a1 is an epic role; the epic drives it");
	assert.equal(canFollowUp(record({ id: "a1", kind: "duck", origin: undefined }), "test-session"), "a1 is a rubber duck");
	assert.equal(canFollowUp(record({ id: "a1", state: "running" }), "test-session"), "a1 is still running");
	assert.equal(canFollowUp(record({ id: "a1", state: "cut-off" }), "test-session"), "a1 was cut off; use /resume-agents");
	assert.equal(canFollowUp(record({ id: "a1", state: "dismissed" }), "test-session"), "a1 was dismissed");
	// A run still marked running under a window that is gone was cut off.
	assert.equal(canFollowUp(record({ id: "a1", state: "running", owner: { instance: "gone", pid: 2_000_000_000 } }), "test-session", "a1", alive), "a1 was cut off; use /resume-agents");
	assert.equal(canFollowUp(record({ id: "a1", state: "running" }), "test-session", "a1", alive), "a1 is still running");
	// The first reason that applies, in order.
	assert.equal(canFollowUp(record({ id: "a1", kind: "duck", origin: "other", state: "dismissed" }), "test-session"), "a1 belongs to another conversation");
	assert.equal(canFollowUp(record({ id: "a1", kind: "role", state: "running" }), "test-session"), "a1 is an epic role; the epic drives it");
});

test("a follow-up whose session file is gone refuses and starts nothing", async () => {
	const w = setup();
	await w.start();
	await w.tool("task", { description: "look around", prompt: "list files" });
	const report = w.nextMessage();
	w.manager.finish("a1", undefined);
	await report;
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), `Cannot follow up a1: its saved session ${sessionPath("a1")} is gone.`);
	assert.equal(w.manager.started.length, 1);
	assert.equal(records()[0].state, "finished");
	assert.equal(w.manager.get("a1")?.status, "done");
});

test("two follow-ups to one run at once: the second is refused", async () => {
	writeRecords([record({ id: "a1" })]);
	const claimed = claimFollowUp(dirs.repo, KNOWN, "a1", "test-session", ME);
	assert.equal(typeof claimed, "object");
	assert.equal((claimed as RunRecord).state, "running");
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a1", "test-session", ME), "a1 is still running");
	assert.equal(records()[0].state, "running");
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a9", "test-session", ME), "no run a9");
});

test("two follow-ups sent through the tool at once: the second is refused", async () => {
	const w = await finishedRun();
	const [one, two] = await Promise.all([
		w.tool("task", { followUp: "a1", description: "", prompt: "First." }),
		w.tool("task", { followUp: "a1", description: "", prompt: "Second." }),
	]);
	assert.equal(one, 'Sent the follow-up to subagent a1 "look around". Its answer arrives as a message when it finishes.');
	assert.equal(two, "Cannot follow up a1: a1 is still running.");
	assert.equal(w.manager.started.length, 2);
	assert.equal(w.manager.started[1].continueNote, "First.");
});

test("claimFollowUp claims only this conversation's finished own run", () => {
	writeRecords([
		record({ id: "a1", origin: "other" }),
		record({ id: "a2", kind: "role", origin: undefined, epic: "e" }),
		record({ id: "a3", state: "cut-off" }),
		record({ id: "a4", state: "dismissed" }),
	]);
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a1", "test-session", ME), "a1 belongs to another conversation");
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a2", "test-session", ME), "a2 is an epic role; the epic drives it");
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a3", "test-session", ME), "a3 was cut off; use /resume-agents");
	assert.equal(claimFollowUp(dirs.repo, KNOWN, "a4", "test-session", ME), "a4 was dismissed");
	assert.deepEqual(
		records().map((r) => r.state),
		["finished", "finished", "cut-off", "dismissed"],
	);
});

test("followUp with role or agent set is refused", async () => {
	const w = await finishedRun();
	const refusal = "Cannot follow up a1: a follow-up keeps the run's agent, model and folder; give only followUp, description, prompt and notesFrom.";
	assert.equal(await w.tool("task", { followUp: "a1", role: "code-writer", description: "", prompt: "More." }), refusal);
	assert.equal(await w.tool("task", { followUp: "a1", subagent_type: "poteto-agent", description: "", prompt: "More." }), refusal);
	assert.equal(await w.tool("task", { followUp: "a1", model: "opus high", description: "", prompt: "More." }), refusal);
	assert.equal(await w.tool("task", { followUp: "a1", worktree: true, description: "", prompt: "More." }), refusal);
	assert.equal(w.manager.started.length, 1);
	assert.equal(records()[0].state, "finished");
});

test("a subagent process refuses followUp outright", async () => {
	for (const env of [{ PSTACK_SUBAGENT_ID: "a1", PSTACK_DEPTH: "1" }, { PSTACK_IN_SANDBOX: "1" }]) {
		Object.assign(process.env, env);
		try {
			const w = setup();
			await w.start();
			assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), "Cannot follow up a1: follow-ups are only for the main session.");
			assert.equal(w.manager.started.length, 0);
		} finally {
			for (const key of Object.keys(env)) delete process.env[key];
		}
	}
});

test("a follow-up that fails to launch leaves the run finished and returns the error", async () => {
	const w = await finishedRun();
	const start = w.manager.start.bind(w.manager);
	w.manager.start = () => {
		throw new Error("spawn EAGAIN");
	};
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), "Cannot follow up a1: spawn EAGAIN.");
	assert.equal(records()[0].state, "finished");
	w.manager.start = start;
	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), /^Sent the follow-up/, "the run can still be followed up");
});

test("in orchestrator mode a follow-up to a run that can edit files is refused, as a new task would be", async () => {
	const w = setup();
	await w.start();
	await w.command("orchestrator", "off");
	await w.tool("task", { description: "edit it", prompt: "p" });
	const report = w.nextMessage();
	w.manager.finish("a1", undefined);
	await report;
	saveSession("a1");
	await w.command("orchestrator", "on");
	assert.equal(
		await w.tool("task", { followUp: "a1", description: "", prompt: "More." }),
		"Cannot follow up a1: it can edit files, and in orchestrator mode a task without role is a read-only helper; ask the user to type /orchestrator off.",
	);
	assert.equal(w.manager.started.length, 1);
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), /^Sent the follow-up/);
	assert.equal(w.manager.started[1].readonly, false);
});

test("a follow-up to a run of another kind or conversation is refused through the tool", async () => {
	const w = setup();
	await w.start();
	writeRecords([record({ id: "a7", kind: "duck", origin: undefined }), record({ id: "a8", origin: "other" })]);
	saveSession("a7");
	saveSession("a8");
	assert.equal(await w.tool("task", { followUp: "a7", description: "", prompt: "More." }), "Cannot follow up a7: a7 is a rubber duck.");
	assert.equal(await w.tool("task", { followUp: "a8", description: "", prompt: "More." }), "Cannot follow up a8: a8 belongs to another conversation.");
	assert.equal(await w.tool("task", { followUp: "a9", description: "", prompt: "More." }), "Cannot follow up a9: no run a9.");
	assert.equal(w.manager.started.length, 0);
});

// ---- in a container ----

const DOCKER = (sandbox: Sandbox): Chosen => ({ sandbox, status: "isolated: docker", engine: "docker" });
const sha = (n: number): string => String(n).padStart(40, "0");

/**
 * A container whose in-place runs edit files in their tree. A finish applies the edits made since the last apply, as
 * ContainerSandbox's finishInPlace does from the host's record of it, and moves the run's start.
 */
class EditsContainer implements Sandbox {
	readonly mode = "container";
	readonly calls: string[] = [];
	readonly edits = new Map<string, string[]>();
	readonly applied = new Map<string, number>();
	readonly starts = new Map<string, string>();
	readonly adopted: string[][] = [];
	mainRoot = dirs.repo;
	status(): string {
		return "isolated: docker";
	}
	keyProblem(): string | undefined {
		return undefined;
	}
	async runCommand(): Promise<CommandResult> {
		return OK;
	}
	async git(args: string[]): Promise<ToolOutput> {
		this.calls.push(`git ${args.join(" ")}`);
		return { stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "" };
	}
	async createWorktree(_mainRoot: string, _label: string, id: string): Promise<Tree> {
		return { branch: `pstack/s1-${id}`, dir: `/work/trees/s1-${id}` };
	}
	async removeWorktree(): Promise<string | undefined> {
		return undefined;
	}
	async exportBranch(_mainRoot: string, tree: Tree, since?: string): Promise<void> {
		this.calls.push(`export ${tree.branch}${since ? ` since ${since}` : ""}`);
	}
	async launchPi(): Promise<PiLaunch> {
		throw new Error("FakeManager launches nothing");
	}
	async stopRun(): Promise<void> {}
	async seedEpic(): Promise<void> {}
	async syncEpic(): Promise<string[]> {
		return [];
	}
	toSandboxPath(hostPath: string): string {
		return hostPath;
	}
	async startInPlace(_mainRoot: string, _cwd: string, id: string): Promise<string> {
		this.calls.push(`start in place ${id}`);
		this.starts.set(id, sha(1));
		return `/work/runs/${id}`;
	}
	/** A finish waits for this, as a long patch does. */
	held: Promise<void> | undefined;
	async finishInPlace(_mainRoot: string, id: string): Promise<string[]> {
		this.calls.push(`finish in place ${id}`);
		await this.held;
		const all = this.edits.get(id) ?? [];
		const fresh = all.slice(this.applied.get(id) ?? 0);
		this.applied.set(id, all.length);
		this.starts.set(id, sha(all.length + 1));
		return [`Applied run ${id}'s changes to the checkout: ${fresh.join(", ")}.`];
	}
	startOf(id: string): string | undefined {
		return this.starts.get(id);
	}
	checkoutOf(): string | undefined {
		return this.mainRoot;
	}
	adoptRun(runId: string, start: string, checkout: string): void {
		this.adopted.push([runId, start, checkout]);
		this.starts.set(runId, start);
	}
	edit(runId: string, file: string): void {
		this.edits.set(runId, [...(this.edits.get(runId) ?? []), file]);
	}
	sessionFile(_mainRoot: string, runId: string): string {
		return `/work/.pstack/sessions/${runId}.jsonl`;
	}
	async sessionExists(): Promise<boolean> {
		return true;
	}
	async removeSession(): Promise<void> {}
	async removeRun(): Promise<void> {}
}

async function containerRun(container: EditsContainer, task: Record<string, unknown> = { description: "edit it", prompt: "p" }) {
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	assert.match(await w.tool("task", task), /^Started subagent a1 /);
	return w;
}

test("a follow-up to a container run brings back only its new edits", async () => {
	const container = new EditsContainer();
	const w = await containerRun(container);
	const key = w.manager.get("a1")?.sandboxRunId as string;
	container.edit(key, "a.txt");
	let report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith(`Applied run ${key}'s changes to the checkout: a.txt.`));

	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "Also b." }), /^Sent the follow-up to subagent a1 /);
	const options = w.manager.started[1];
	assert.equal(options.cwd, `/work/runs/${key}`, "its own tree");
	assert.equal(options.sessionFile, "/work/.pstack/sessions/a1.jsonl");
	assert.deepEqual(options.record, { kind: "own", origin: "test-session", sandboxRunId: key, sandboxStart: sha(2), checkout: dirs.repo });
	assert.deepEqual(container.adopted, [], "this process knows the run's start already");
	container.edit(key, "b.txt");
	report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith(`Applied run ${key}'s changes to the checkout: b.txt.`), "only what changed since the last apply");
	assert.deepEqual(container.calls.filter((c) => c.includes("in place")), [`start in place ${key}`, `finish in place ${key}`, `finish in place ${key}`], "never startInPlace again");
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);

	// In a new Pi, the follow-up adopts the recorded start and checkout before it works on.
	const fresh = new EditsContainer();
	const v = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(fresh) } });
	await v.start();
	await [...cores().values()].find((c) => c.manager === v.manager)?.resuming;
	await v.command("orchestrator", "off");
	assert.match(await v.tool("task", { followUp: "a1", description: "", prompt: "Also c." }), /^Sent the follow-up/);
	assert.deepEqual(fresh.adopted, [[key, sha(2), dirs.repo]], "the start the follow-up recorded");
	assert.ok(!fresh.calls.some((c) => c.startsWith("start in place")));
	fresh.edit(key, "c.txt");
	report = v.nextMessage();
	v.manager.finish("a1", undefined);
	assert.ok((await report).endsWith(`Applied run ${key}'s changes to the checkout: c.txt.`));
});

test("a follow-up while the run's work is still coming back is refused until its report is made", async () => {
	const container = new EditsContainer();
	let release!: () => void;
	container.held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const w = await containerRun(container);
	const key = w.manager.get("a1")?.sandboxRunId as string;
	container.edit(key, "a.txt");
	const report = w.nextMessage();
	w.manager.finish("a1", undefined);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(records()[0].state, "finished", "the record ends with the run");
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "Also b." }), "Cannot follow up a1: a1 is still running.");
	assert.equal(w.manager.started.length, 1);
	release();
	assert.ok((await report).endsWith(`Applied run ${key}'s changes to the checkout: a.txt.`));
	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "Also b." }), /^Sent the follow-up/);
});

test("a follow-up to a container worktree run brings its whole branch back", async () => {
	const container = new EditsContainer();
	const w = await containerRun(container, { description: "fix it", prompt: "p", worktree: true });
	let report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith("Branch pstack/s1-a1 is in the host repo."));
	container.calls.length = 0;
	assert.match(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), /^Sent the follow-up/);
	assert.deepEqual(w.manager.started[1].worktree, { branch: "pstack/s1-a1", dir: "/work/trees/s1-a1" });
	report = w.nextMessage();
	w.manager.finish("a1", undefined);
	assert.ok((await report).endsWith("Branch pstack/s1-a1 is in the host repo."));
	// Its folder is checked in the volume; no start is read from the tree, nothing is counted from one, and the export has no since.
	assert.deepEqual(container.calls, ["git rev-parse --git-dir", "export pstack/s1-a1"]);
});

test("a follow-up to a container run is refused in a session that runs agents on the host", async () => {
	const w = setup();
	await w.start();
	await w.command("orchestrator", "off");
	writeRecords([record({ id: "a1", cwd: "/work/runs/a1-0123abcd", sessionFile: "/work/.pstack/sessions/a1.jsonl", sandboxRunId: "a1-0123abcd", sandboxStart: sha(1), checkout: dirs.repo })]);
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), "Cannot follow up a1: it ran in a container, and this session runs agents on the host.");
	assert.equal(w.manager.started.length, 0);
	assert.equal(records()[0].state, "finished");
});

test("a follow-up to a container run whose recorded checkout is not a worktree of this repo is refused", async () => {
	const container = new EditsContainer();
	const w = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", deps: { chooseSandbox: async () => DOCKER(container) } });
	await w.start();
	await new Promise((resolve) => setImmediate(resolve));
	await w.command("orchestrator", "off");
	writeRecords([
		record({ id: "a1", cwd: "/work/runs/a1-0123abcd", sessionFile: "/work/.pstack/sessions/a1.jsonl", sandboxRunId: "a1-0123abcd", sandboxStart: sha(1), checkout: join(dirs.home, "elsewhere") }),
	]);
	assert.equal(await w.tool("task", { followUp: "a1", description: "", prompt: "More." }), "Cannot follow up a1: its recorded checkout is not a worktree of this repo.");
	assert.equal(w.manager.started.length, 0);
	assert.deepEqual(container.adopted, []);
	assert.ok(!container.calls.some((c) => c.includes("in place")));
});
