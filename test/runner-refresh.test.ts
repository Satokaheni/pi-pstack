// Refreshing a run at its next safe break: after a turn whose tool results Pi has saved. No Pi starts: each launch is a
// small node process that prints the events a script gives it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type RunJournal, RunEvents, type SpawnOptions, type SubagentRun, SubagentManager } from "../extensions/pstack/runner.ts";
import type { PiLaunch, Sandbox } from "../extensions/pstack/sandbox.ts";

const NOTE = "Your skills, agent instructions or project context were updated. Carry on from where you were.";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pstack-refresh-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const line = (event: object) => JSON.stringify(event);
const TOOL_START = line({ type: "tool_execution_start", toolName: "read", toolCallId: "t1", args: { path: "f1.ts" } });
const TOOL_END = line({ type: "tool_execution_end", toolCallId: "t1", result: { content: [] } });
const TURN_WITH_TOOLS = line({ type: "turn_end", message: { role: "assistant" }, toolResults: [{ role: "toolResult", toolCallId: "t1" }] });
const TURN_LAST = line({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
const reply = (text: string) => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });

/** A node script that prints each line, waits at each `{ gate }` until that file exists, then exits or keeps running. */
function script(steps: (string | { gate: string })[], end: "hang" | "exit"): string {
	return `const fs = require("fs");
(async () => {
	for (const step of ${JSON.stringify(steps)}) {
		if (typeof step === "string") process.stdout.write(step + "\\n");
		else while (!fs.existsSync(step.gate)) await new Promise((r) => setTimeout(r, 10));
	}
	${end === "hang" ? "setInterval(() => {}, 1000);" : ""}
})();`;
}

const hangs = (...steps: (string | { gate: string })[]) => script(steps, "hang");
const exits = (...steps: (string | { gate: string })[]) => script(steps, "exit");

interface Box {
	sandbox: Sandbox;
	launches: { files: Record<string, string>; args: string[] }[];
	/** launch n, stop, cleanup n: in the order they happened. */
	log: string[];
	/** The pid of the newest launch's process, once it spawned. */
	pids: number[];
}

/**
 * A sandbox whose nth launch runs the nth script. Its stopRun waits for `killAfter`, kills the process unless `kill` is
 * false, then waits for `hold`. `launchError` makes the launch with that number reject.
 */
function box(
	scripts: string[],
	opts: { kill?: boolean; killAfter?: Promise<void>; hold?: Promise<void>; launchError?: { at: number; error: Error }; lost?: boolean } = {},
): Box {
	const launches: Box["launches"] = [];
	const log: string[] = [];
	const pids: number[] = [];
	const sandbox = {
		mode: "plain",
		lost: opts.lost ?? false,
		launchPi: async (_runId: string, files: Record<string, string>, _cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch> => {
			const n = launches.length + 1;
			const paths = Object.fromEntries(Object.keys(files).map((name) => [name, `/briefs/${name}`]));
			launches.push({ files, args: args(paths) });
			log.push(`launch ${n}`);
			if (opts.launchError?.at === n) throw opts.launchError.error;
			const source = scripts[n - 1];
			if (source === undefined) throw new Error(`no script for launch ${n}`);
			return { command: process.execPath, args: ["-e", source], cwd: ".", env: { ...process.env, ...env }, cleanup: () => log.push(`cleanup ${n}`) };
		},
		stopRun: async (_runId: string, pid: number | undefined, exited?: () => boolean) => {
			log.push("stop");
			if (pid !== undefined) pids.push(pid);
			await opts.killAfter;
			try {
				if (opts.kill !== false && pid !== undefined && !exited?.()) process.kill(pid);
			} catch {
				// A second stop found it gone, as a real sandbox's may.
			}
			await opts.hold;
		},
	};
	return { sandbox: sandbox as unknown as Sandbox, launches, log, pids };
}

const options = (sandbox: Sandbox, over: Partial<SpawnOptions> = {}): SpawnOptions => ({
	label: "l",
	agent: "general",
	prompt: "the task",
	cwd: ".",
	readonly: false,
	background: true,
	depth: 0,
	sandbox,
	sessionFile: join(root, "a1.jsonl"),
	...over,
});

/** Resolves once `ok()` holds; fails the test after 5 s instead of hanging it. */
async function until(ok: () => boolean, what = "the condition"): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!ok()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const childOf = (manager: SubagentManager, id: string) =>
	(manager as unknown as { processes: Map<string, { child?: { pid?: number } }> }).processes.get(id)?.child;

test("RunEvents calls onTurnEnd on turn_end, with whether the turn had tool results", () => {
	const run = { turns: 0, cost: 0, output: "" } as SubagentRun;
	const seen: boolean[] = [];
	const events = new RunEvents(run, () => {}, () => {}, "l", (withTools) => seen.push(withTools));
	events.handle(TOOL_START);
	events.handle(TOOL_END);
	assert.deepEqual(seen, [], "a tool's start and end are not a break");
	events.handle(TURN_WITH_TOOLS);
	events.handle(TURN_LAST);
	events.handle(line({ type: "turn_end", message: { role: "assistant" } }));
	assert.deepEqual(seen, [true, false, false]);
});

test("refresh stops a run only after turn_end, never between tool_execution_start and tool_execution_end", async () => {
	const gate = join(root, "gate");
	const b = box([hangs(TOOL_START, { gate }, TOOL_END, TURN_WITH_TOOLS), exits(reply("finished"))]);
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	await until(() => run.activity === "read f1.ts", "the tool to start");
	assert.equal(manager.refreshAll(NOTE), 1);
	assert.equal(run.refreshPending, true);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(b.log, ["launch 1"], "no stop while the tool runs");
	writeFileSync(gate, "");
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.deepEqual(b.log, ["launch 1", "stop", "cleanup 1", "launch 2", "cleanup 2"], "stopped at the turn's end; relaunched only after the old launch was cleaned up");
});

test("refresh does not stop a run on a turn_end without tool results", async () => {
	const b = box([exits(reply("all done"), TURN_LAST)]);
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	assert.equal(manager.refreshAll(NOTE), 1);
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.equal(done.output, "all done");
	assert.deepEqual(b.log, ["launch 1", "cleanup 1"]);
	assert.ok(!done.refreshPending, "a finished run has no refresh pending");
});

function recordingJournal(): { calls: string[]; journal: RunJournal } {
	const calls: string[] = [];
	return {
		calls,
		journal: {
			started: (run) => calls.push(`started ${run.id}`),
			activity: (run) => calls.push(`activity ${run.id}`),
			ended: (run) => calls.push(`ended ${run.id} ${run.status} ${run.endReason}`),
		},
	};
}

test("a refreshed run keeps its id and SubagentRun, and done resolves once, after the continued process ends", async () => {
	const b = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits(reply("finished"))]);
	const { calls, journal } = recordingJournal();
	const manager = new SubagentManager(() => {}, journal);
	const file = join(root, "a1.jsonl");
	const run = manager.start("a1", options(b.sandbox, { sessionFile: file }));
	const seen: { status: string; launches: number; pending?: boolean }[] = [];
	manager.subscribe(() => seen.push({ status: run.status, launches: b.launches.length, pending: run.refreshPending }));
	let resolved = 0;
	let launchesAtEnd = 0;
	void run.done.then(() => {
		resolved++;
		launchesAtEnd = b.launches.length;
	});
	assert.equal(manager.refreshAll(NOTE), 1);

	const done = await run.done;
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(done, run, "the same SubagentRun");
	assert.equal(resolved, 1);
	assert.equal(launchesAtEnd, 2, "done waits for the continued process");
	assert.deepEqual(
		manager.runs.map((r) => r.id),
		["a1"],
	);
	assert.equal(manager.get("a1"), run);
	assert.equal(done.status, "done");
	assert.equal(done.endReason, "done");
	assert.equal(done.output, "finished");
	assert.deepEqual(
		seen.filter((s) => s.status !== "running").map((s) => s.status),
		["done"],
		"running throughout the refresh",
	);
	assert.ok(
		seen.some((s) => s.status === "running" && s.launches === 2 && s.pending === false),
		"the dashboard sees the refresh cleared once the run restarted",
	);

	const [, second] = b.launches;
	assert.equal(second.args.at(-1), NOTE, "continued with the note");
	assert.deepEqual(Object.keys(second.files), [], "no task.md: the session holds the task");
	assert.deepEqual(second.args.slice(second.args.indexOf("--session"), second.args.indexOf("--session") + 2), ["--session", file]);
	assert.deepEqual(
		calls.filter((c) => !c.startsWith("activity")),
		["started a1", "ended a1 done done"],
		"the refresh is neither an end nor a start for the journal",
	);
});

test("a refreshed run reads its agent prompt again from agentSource", async () => {
	const b = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits()]);
	const manager = new SubagentManager(() => {});
	let reads = 0;
	const run = manager.start("a1", options(b.sandbox, { agentPrompt: "old role", agentSource: () => (reads++, "new role") }));
	manager.refreshAll(NOTE);
	await run.done;
	assert.equal(b.launches[0].files["agent.md"], "old role");
	assert.equal(b.launches[1].files["agent.md"], "new role");
	assert.equal(reads, 1, "read at the restart only");

	// A source that finds nothing keeps the prompt the run had.
	const kept = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits()]);
	const again = manager.start("a2", options(kept.sandbox, { sessionFile: join(root, "a2.jsonl"), agentPrompt: "old role", agentSource: () => undefined }));
	manager.refreshAll(NOTE);
	await again.done;
	assert.equal(kept.launches[1].files["agent.md"], "old role");
});

test("stopping a run whose refresh is pending ends it as stopped and starts nothing", async () => {
	const manager = new SubagentManager(() => {});

	// Marked, then stopped before its break.
	const early = box([hangs(TOOL_START)]);
	const one = manager.start("a1", options(early.sandbox));
	manager.refreshAll(NOTE);
	await until(() => childOf(manager, "a1")?.pid !== undefined, "a1 to spawn");
	assert.equal(manager.stop("a1"), true);
	assert.equal((await one.done).status, "stopped");
	assert.deepEqual(early.log, ["launch 1", "stop", "cleanup 1"]);

	// Stopped while the refresh stop is on its way: the user's stop wins.
	const midway = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits()], { kill: false });
	const two = manager.start("a2", options(midway.sandbox, { sessionFile: join(root, "a2.jsonl") }));
	manager.refreshAll(NOTE);
	await until(() => midway.log.includes("stop"), "the refresh stop");
	assert.equal(manager.stop("a2"), true);
	process.kill(midway.pids[0]);
	const ended = await two.done;
	assert.equal(ended.status, "stopped");
	assert.equal(ended.endReason, "stopped");
	assert.ok(!midway.log.includes("launch 2"), midway.log.join(", "));

	// Stopped after the old process exited, before the relaunch: nothing launches.
	let release!: () => void;
	const hold = new Promise<void>((resolve) => (release = resolve));
	const gap = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits()], { hold });
	const three = manager.start("a3", options(gap.sandbox, { sessionFile: join(root, "a3.jsonl") }));
	manager.refreshAll(NOTE);
	await until(() => gap.log.includes("cleanup 1"), "the old process to exit");
	assert.equal(manager.stop("a3"), true);
	release();
	const last = await three.done;
	assert.equal(last.status, "stopped");
	assert.deepEqual(gap.log, ["launch 1", "stop", "cleanup 1"]);
});

test("refreshAll counts only running runs with a session file", async () => {
	const manager = new SubagentManager(() => {});
	const finished = manager.start("a3", options(box([exits()]).sandbox, { sessionFile: join(root, "a3.jsonl") }));
	await finished.done;
	const a1 = manager.start("a1", options(box([hangs()]).sandbox));
	const a2 = manager.start("a2", options(box([hangs()]).sandbox, { sessionFile: undefined }));
	// Its engine stopped answering: a relaunch could not start.
	const a4 = manager.start("a4", options(box([hangs()], { lost: true }).sandbox, { sessionFile: join(root, "a4.jsonl") }));
	// The caller's isolation policy would refuse it now.
	const a5 = manager.start("a5", options(box([hangs()]).sandbox, { sessionFile: join(root, "a5.jsonl") }));
	assert.equal(
		manager.refreshAll(NOTE, (run) => (run.id === "a5" ? "requireIsolation refuses host agents" : undefined)),
		1,
	);
	assert.deepEqual(
		[a1, a2, finished, a4, a5].map((r) => r.refreshPending ?? false),
		[true, false, false, false, false],
	);
	await until(() => ["a1", "a2", "a4", "a5"].every((id) => childOf(manager, id)?.pid !== undefined), "the runs to spawn");
	manager.stopAll();
	await Promise.all([a1.done, a2.done, a4.done, a5.done]);
});

test("a run still launching when refresh is called is stopped at its first turn_end with tool results", async () => {
	const b = box([hangs(reply("looking"), TURN_LAST, TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits(reply("finished"))]);
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	assert.equal(childOf(manager, "a1"), undefined, "still launching");
	assert.equal(manager.refreshAll(NOTE), 1);
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.equal(done.output, "finished");
	assert.deepEqual(b.log, ["launch 1", "stop", "cleanup 1", "launch 2", "cleanup 2"]);
});

test("a relaunch that cannot start ends the run failed with the reason, and done resolves once", async () => {
	const b = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS)], { launchError: { at: 2, error: new Error("the docker engine stopped answering") } });
	const { calls, journal } = recordingJournal();
	const manager = new SubagentManager(() => {}, journal);
	const run = manager.start("a1", options(b.sandbox));
	let resolved = 0;
	void run.done.then(() => resolved++);
	manager.refreshAll(NOTE);
	const done = await run.done;
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(resolved, 1);
	assert.equal(done.status, "failed");
	assert.equal(done.endReason, "failed");
	assert.match(done.error ?? "", /the docker engine stopped answering/);
	assert.ok(!done.refreshPending);
	assert.deepEqual(
		calls.filter((c) => !c.startsWith("activity")),
		["started a1", "ended a1 failed failed"],
	);
	assert.equal(manager.running().length, 0);

	// A process that cannot spawn at the relaunch fails the run the same way.
	const spawnFails = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS)]);
	const original = spawnFails.sandbox.launchPi.bind(spawnFails.sandbox);
	(spawnFails.sandbox as { launchPi: Sandbox["launchPi"] }).launchPi = async (...args) => {
		if (spawnFails.launches.length === 1) {
			spawnFails.launches.push({ files: {}, args: [] });
			return { command: join(root, "no-such-pi"), args: [], cwd: ".", env: process.env, cleanup: () => {} };
		}
		return original(...args);
	};
	const two = manager.start("a2", options(spawnFails.sandbox, { sessionFile: join(root, "a2.jsonl") }));
	manager.refreshAll(NOTE);
	const failed = await two.done;
	assert.equal(failed.status, "failed");
	assert.match(failed.error ?? "", /ENOENT|no-such-pi/);
});

test("a run that reaches its final reply while its refresh stop is on the way is not relaunched", async () => {
	const b = box([exits(TOOL_START, TOOL_END, TURN_WITH_TOOLS, reply("final"), TURN_LAST)], { kill: false });
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	assert.equal(manager.refreshAll(NOTE), 1);
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.equal(done.endReason, "done");
	assert.equal(done.output, "final");
	assert.ok(!done.refreshPending);
	assert.equal(b.launches.length, 1, b.log.join(", "));
});

test("a run killed by its refresh stop after its final reply ends done with that reply, and is not relaunched", async () => {
	const gate = join(root, "gate");
	let kill!: () => void;
	const killAfter = new Promise<void>((resolve) => (kill = resolve));
	// The reply and its turn's end in one write: the kill below must not land between them.
	const b = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS, { gate }, `${reply("final")}\n${TURN_LAST}`), exits(reply("again"))], { killAfter });
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	assert.equal(manager.refreshAll(NOTE), 1);
	await until(() => b.log.includes("stop"), "the refresh stop");
	writeFileSync(gate, "");
	await until(() => run.output === "final", "the final reply");
	kill();
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.equal(done.endReason, "done");
	assert.equal(done.output, "final");
	assert.equal(done.error, undefined);
	assert.ok(!done.refreshPending);
	assert.equal(b.launches.length, 1, b.log.join(", "));
});

test("a run the isolation policy refuses by its break is not stopped; it carries on unrefreshed", async () => {
	const gate = join(root, "gate");
	const b = box([exits(TOOL_START, TOOL_END, { gate }, TURN_WITH_TOOLS, reply("finished"), TURN_LAST), exits(reply("again"))]);
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	let refusal: string | undefined;
	const seen: Sandbox[] = [];
	const canRelaunch = (_run: SubagentRun, sandbox: Sandbox) => {
		seen.push(sandbox);
		return refusal;
	};
	assert.equal(manager.refreshAll(NOTE, canRelaunch), 1);
	assert.equal(run.refreshPending, true);
	// requireIsolation went on between the mark and the break.
	refusal = "requireIsolation is on in workflow.json and agents are not isolated";
	let changes = 0;
	manager.subscribe(() => changes++);
	writeFileSync(gate, "");
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.equal(done.output, "finished");
	assert.ok(!done.refreshPending);
	assert.deepEqual(b.log, ["launch 1", "cleanup 1"], "never stopped, never relaunched");
	assert.ok(seen.length >= 2 && seen.every((sandbox) => sandbox === b.sandbox), "asked at the mark and again at the break, with the run's sandbox");
	assert.ok(changes > 0);
});

test("a run whose sandbox is lost by its break is not stopped; it carries on unrefreshed", async () => {
	const gate = join(root, "gate");
	const b = box([exits(TOOL_START, TOOL_END, { gate }, TURN_WITH_TOOLS, reply("finished"), TURN_LAST), exits(reply("again"))]);
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	assert.equal(manager.refreshAll(NOTE), 1);
	(b.sandbox as { lost: boolean }).lost = true;
	writeFileSync(gate, "");
	await until(() => b.log.length > 1 || run.refreshPending === false, "the break");
	assert.equal(run.refreshPending, false, "cleared at the break");
	const done = await run.done;
	assert.equal(done.status, "done");
	assert.deepEqual(b.log, ["launch 1", "cleanup 1"]);
});

test("a policy that refuses the run while its refresh stop lands fails it with the reason, and never relaunches it", async () => {
	let kill!: () => void;
	const killAfter = new Promise<void>((resolve) => (kill = resolve));
	const b = box([hangs(TOOL_START, TOOL_END, TURN_WITH_TOOLS), exits(reply("again"))], { killAfter });
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(b.sandbox));
	let refusal: string | undefined;
	assert.equal(manager.refreshAll(NOTE, () => refusal), 1);
	await until(() => b.log.includes("stop"), "the refresh stop");
	refusal = "requireIsolation is on in workflow.json and agents are not isolated";
	kill();
	const done = await run.done;
	assert.equal(done.status, "failed");
	assert.equal(done.error, "Could not restart the run to pick up updated skills and agent files: requireIsolation is on in workflow.json and agents are not isolated");
	assert.equal(b.launches.length, 1, b.log.join(", "));
});

// ---- the limits on one run ----

const paid = (cost: number) => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "so far" }], stopReason: "toolUse", usage: { cost: { total: cost } } } });
const TURN = [paid(1), TOOL_START, TOOL_END, TURN_WITH_TOOLS];

test("a run is stopped once the turn that reaches its limit has ended, as failed, with what it had", async () => {
	for (const [limits, error] of [[{ turns: 2, cost: 0 }, /^Stopped at its limit of 2 turns/], [{ turns: 0, cost: 2 }, /^Stopped at its limit of \$2\.00/]] as const) {
		const b = box([hangs(...TURN, ...TURN)]);
		const run = await new SubagentManager(() => {}, undefined, { limits: () => limits }).start("a1", options(b.sandbox)).done;
		assert.deepEqual([run.status, run.endReason, run.limited, run.turns, run.output], ["failed", "failed", true, 2, "so far"]);
		assert.match(run.error ?? "", error);
		assert.deepEqual(b.log, ["launch 1", "stop", "cleanup 1"]);
	}
});

test("a run that gives its final reply on the turn of its limit is done", async () => {
	const b = box([exits(...TURN, reply("the report"), TURN_LAST)]);
	const run = await new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 2, cost: 0 }) }).start("a1", options(b.sandbox)).done;
	assert.deepEqual([run.status, run.limited, run.output], ["done", undefined, "the report"]);
	assert.deepEqual(b.log, ["launch 1", "cleanup 1"]);
});

test("a run that gives its final reply before the limit's stop lands is done", async () => {
	const b = box([exits(...TURN, reply("the report"), TURN_LAST)], { kill: false });
	const run = await new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) }).start("a1", options(b.sandbox)).done;
	assert.deepEqual([run.status, run.limited, run.error, run.output], ["done", undefined, undefined, "the report"]);
});

test("the limit's stop is sent once, also when more turns end before it lands", async () => {
	const b = box([exits(...TURN, ...TURN, ...TURN)], { kill: false });
	const run = await new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) }).start("a1", options(b.sandbox)).done;
	assert.deepEqual([run.status, run.limited], ["failed", true]);
	assert.equal(b.log.filter((entry) => entry === "stop").length, 1);
});

test("a run at its limit is not started again by a refresh, and one refreshed earlier keeps its count", async () => {
	const go = join(root, "go");
	const atLimit = box([hangs({ gate: go }, ...TURN)]);
	const m1 = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) });
	const first = m1.start("a1", options(atLimit.sandbox));
	await until(() => atLimit.launches.length === 1);
	assert.equal(m1.refreshAll(NOTE), 1);
	writeFileSync(go, "");
	assert.equal((await first.done).status, "failed");
	assert.equal(first.refreshPending, false);
	assert.equal(atLimit.launches.length, 1);

	const refreshed = box([hangs({ gate: go }, ...TURN), hangs(...TURN)]);
	const m2 = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 2, cost: 0 }) });
	rmSync(go);
	const second = m2.start("a1", options(refreshed.sandbox));
	await until(() => refreshed.launches.length === 1);
	m2.refreshAll(NOTE);
	writeFileSync(go, "");
	assert.equal((await second.done).limited, true);
	assert.deepEqual([second.turns, refreshed.launches.length], [2, 2]);
});

test("a run the user stops at its limit is stopped, not failed", async () => {
	let land!: () => void;
	const b = box([hangs(...TURN)], { killAfter: new Promise((resolve) => (land = resolve)) });
	const m = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) });
	const run = m.start("a1", options(b.sandbox));
	await until(() => b.log.includes("stop"));
	m.stop("a1");
	land();
	await run.done;
	assert.deepEqual([run.status, run.endReason, run.limited, run.error], ["stopped", "stopped", undefined, undefined]);
});

test("a run that the limit's stop kills after its final reply is done", async () => {
	let land!: () => void;
	const gate = join(root, "gate");
	const b = box([hangs(...TURN, { gate }, `${reply("the report")}\n${TURN_LAST}`)], { killAfter: new Promise((resolve) => (land = resolve)) });
	const run = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) }).start("a1", options(b.sandbox));
	await until(() => b.log.includes("stop"));
	writeFileSync(gate, "");
	await until(() => run.output === "the report");
	land();
	await run.done;
	assert.deepEqual([run.status, run.limited, run.error, run.output], ["done", undefined, undefined, "the report"]);
});

test("a run that reaches its limit while its refresh stop lands fails, and is not started again", async () => {
	let land!: () => void;
	const gate = join(root, "gate");
	const b = box([hangs(...TURN, { gate }, ...TURN), exits(reply("again"), TURN_LAST)], { killAfter: new Promise((resolve) => (land = resolve)) });
	const m = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 2, cost: 0 }) });
	const run = m.start("a1", options(b.sandbox));
	assert.equal(m.refreshAll(NOTE), 1);
	await until(() => b.log.includes("stop"));
	writeFileSync(gate, "");
	await until(() => b.log.filter((entry) => entry === "stop").length === 2, "the limit's stop");
	land();
	await run.done;
	assert.deepEqual([run.status, run.limited, b.launches.length], ["failed", true, 1]);
});

test("a run at its limit ends only when the sandbox's stop is through, so a follow-up never meets that stop", async () => {
	let release!: () => void;
	const b = box([hangs(...TURN)], { hold: new Promise((resolve) => (release = resolve)) });
	const run = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 1, cost: 0 }) }).start("a1", options(b.sandbox));
	await until(() => b.pids.length === 1);
	await until(() => {
		try {
			process.kill(b.pids[0], 0);
			return false;
		} catch {
			return true;
		}
	}, "the process's exit");
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(run.status, "running");
	release();
	await run.done;
	assert.deepEqual([run.status, run.limited], ["failed", true]);
});

test("a run passes its limits on to the helpers it starts", async () => {
	const seen: NodeJS.ProcessEnv[] = [];
	const b = box([exits(reply("ok"), TURN_LAST)]);
	const launchPi = b.sandbox.launchPi.bind(b.sandbox);
	b.sandbox.launchPi = (id, files, cwd, env, args) => (seen.push(env), launchPi(id, files, cwd, env, args));
	await new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 5, cost: 1.5 }) }).start("a1", options(b.sandbox)).done;
	assert.deepEqual([seen[0].PSTACK_MAX_TURNS, seen[0].PSTACK_MAX_COST], ["5", "1.5"]);
});
