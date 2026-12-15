// Saved sessions, lasting ids, the run journal and continuing a run. No Pi starts: each launch is a small node process.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { inPlaceRun } from "../extensions/pstack/index.ts";
import { type RunJournal, type SpawnOptions, SubagentManager } from "../extensions/pstack/runner.ts";
import type { PiLaunch, Sandbox } from "../extensions/pstack/sandbox.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pstack-sessions-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

interface Launched {
	files: Record<string, string>;
	args: string[];
}

/** A sandbox whose launch runs `script` in node and records the files and Pi arguments it was given. */
function scriptSandbox(script: string, launched: Launched[] = []): Sandbox {
	return {
		mode: "plain",
		launchPi: async (_runId: string, files: Record<string, string>, _cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch> => {
			const paths = Object.fromEntries(Object.keys(files).map((name) => [name, `/briefs/${name}`]));
			launched.push({ files, args: args(paths) });
			return { command: process.execPath, args: ["-e", script], cwd: ".", env: { ...process.env, ...env }, cleanup: () => {} };
		},
		stopRun: async () => {},
	} as unknown as Sandbox;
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
	...over,
});

const toolLine = (n: number) => JSON.stringify({ type: "tool_execution_start", toolName: "read", toolCallId: `t${n}`, args: { path: `f${n}.ts` } });
const prints = (...lines: string[]) => `process.stdout.write(${JSON.stringify(lines.map((l) => `${l}\n`).join(""))})`;

test("the runner passes --session with the run's session file and never --no-session", async () => {
	const launched: Launched[] = [];
	const manager = new SubagentManager(() => {});
	const file = join(root, ".pi", "pstack", "sessions", "a1.jsonl");
	await manager.start("a1", options(scriptSandbox("", launched), { sessionFile: file })).done;
	const [{ args, files }] = launched;
	const at = args.indexOf("--session");
	assert.ok(at >= 0, args.join(" "));
	assert.equal(args[at + 1], file);
	assert.ok(!args.includes("--no-session"));
	assert.deepEqual(Object.keys(files), ["task.md"]);
	assert.equal(args.at(-2), "@/briefs/task.md");
});

test("a run with no session file (a helper a subagent starts) keeps --no-session", async () => {
	const launched: Launched[] = [];
	await new SubagentManager(() => {}).start("a1", options(scriptSandbox("", launched))).done;
	assert.ok(launched[0].args.includes("--no-session"));
	assert.ok(!launched[0].args.includes("--session"));
});

test("a continued run passes the note as its prompt and sends no task.md", async () => {
	const launched: Launched[] = [];
	const manager = new SubagentManager(() => {});
	const file = join(root, "a4.jsonl");
	const note = "Pi restarted while you worked. Carry on from where you stopped.";
	await manager.start("a4", options(scriptSandbox("", launched), { sessionFile: file, continueNote: note, agentPrompt: "the role" })).done;
	const [{ args, files }] = launched;
	assert.deepEqual(Object.keys(files), ["agent.md"], "no task.md: the session holds the task");
	assert.equal(args.at(-1), note, "the note is the last argument");
	assert.equal(args.filter((a) => a === note || a.startsWith("@")).length, 1, "and the only prompt");
	assert.deepEqual(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2), ["--session", file]);
	assert.ok(args.includes("--append-system-prompt"));
});

test("a continued run without a session file is refused", () => {
	const manager = new SubagentManager(() => {});
	assert.throws(() => manager.start("a1", options(scriptSandbox(""), { continueNote: "go on" })), /session file/);
});

test("continuing a run in the same process replaces its finished row and clears its stop", async () => {
	const manager = new SubagentManager(() => {});
	const file = join(root, "a1.jsonl");
	const first = manager.start("a1", options(scriptSandbox("setTimeout(() => {}, 30000)"), { sessionFile: file }));
	// The launch resolves and the child spawns on a later tick; the fake stopRun kills nothing, so the test does.
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(manager.stop("a1"), true);
	const live = (manager as unknown as { processes: Map<string, { child?: { pid?: number } }> }).processes.get("a1");
	process.kill(live?.child?.pid as number);
	assert.equal((await first.done).status, "stopped");

	const again = manager.start("a1", options(scriptSandbox(""), { sessionFile: file, continueNote: "go on" }));
	assert.deepEqual(
		manager.runs.map((r) => r.id),
		["a1"],
		"one row per id",
	);
	assert.equal(manager.get("a1"), again);
	const done = await again.done;
	assert.equal(done.status, "done", "the old stop does not mark the new run stopped");
});

test("starting an id that is still running is refused", async () => {
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(scriptSandbox(""), { sessionFile: join(root, "a1.jsonl") }));
	assert.throws(() => manager.start("a1", options(scriptSandbox(""), { sessionFile: join(root, "a1.jsonl"), continueNote: "go on" })), /still running/);
	await run.done;
});

test('seedIds(["a3", "a12", "x"]) makes the next id a13', () => {
	const local = new SubagentManager(() => {});
	local.seedIds(["a3", "a12", "x"]);
	assert.equal(local.reserveId(), "a13");
	assert.equal(local.reserveId(), "a14");

	const shared = new SubagentManager(() => {}, undefined, { idRoot: root });
	shared.seedIds(["a3", "a12", "x"]);
	assert.equal(shared.reserveId(), "a13");
	// A seed never lowers the counter.
	shared.seedIds(["a2"]);
	assert.equal(shared.reserveId(), "a14");
});

test("two managers on one root never hand out the same id", () => {
	const one = new SubagentManager(() => {}, undefined, { idRoot: root });
	const two = new SubagentManager(() => {}, undefined, { idRoot: root });
	const ids: string[] = [];
	for (let i = 0; i < 10; i++) ids.push(one.reserveId(), two.reserveId());
	assert.equal(new Set(ids).size, ids.length, ids.join(" "));
	assert.deepEqual(ids.slice(0, 4), ["a1", "a2", "a3", "a4"]);
	// A window started later is seeded from the records; the shared counter is already past them.
	const three = new SubagentManager(() => {}, undefined, { idRoot: root });
	three.seedIds(["a5"]);
	assert.equal(three.reserveId(), "a21");
	// A seed above the shared counter wins.
	two.seedIds(["a40"]);
	assert.equal(two.reserveId(), "a41");
	assert.equal(one.reserveId(), "a42");
	assert.equal(readFileSync(join(root, ".pi", "pstack", "next-id"), "utf8").trim(), "43");
});

test("a manager with no id root keeps its own counter and writes nothing", () => {
	const helper = new SubagentManager(() => {});
	assert.deepEqual([helper.reserveId(), helper.reserveId()], ["a1", "a2"]);
	assert.equal(existsSync(join(root, ".pi")), false);
});

interface Seen {
	calls: string[];
	journal: RunJournal;
}

function recordingJournal(): Seen {
	const calls: string[] = [];
	return {
		calls,
		journal: {
			started: (run, o) => calls.push(`started ${run.id} ${o.record?.kind ?? "-"}`),
			activity: (run) => calls.push(`activity ${run.id} ${run.activity}`),
			ended: (run) => calls.push(`ended ${run.id} ${run.status} ${run.endReason}`),
		},
	};
}

test("the journal sees started, then activity at most every 15 s, then ended", async () => {
	const { calls, journal } = recordingJournal();
	// Each activity check reads the clock once: the second tool event comes 5 s after the first, the third 20 s after it.
	const times = [0, 5_000, 20_000];
	const manager = new SubagentManager(() => {}, journal, { now: () => times.shift() ?? 99_000 });
	const run = manager.start("a1", options(scriptSandbox(prints(toolLine(1), toolLine(2), toolLine(3))), { sessionFile: join(root, "a1.jsonl"), record: { kind: "own", origin: "s1" } }));
	assert.deepEqual(calls, ["started a1 own"], "started inside start, before the launch");
	await run.done;
	assert.deepEqual(calls, ["started a1 own", "activity a1 read f1.ts", "activity a1 read f3.ts", "ended a1 done done"]);
});

test("a run without a session file is not journaled", async () => {
	const { calls, journal } = recordingJournal();
	await new SubagentManager(() => {}, journal).start("a1", options(scriptSandbox(prints(toolLine(1))))).done;
	assert.deepEqual(calls, []);
});

test("stopAll('quit') ends runs with endReason quit, an explicit stop with stopped", async () => {
	const { calls, journal } = recordingJournal();
	const manager = new SubagentManager(() => {}, journal);
	const kill = (id: string) => {
		const live = (manager as unknown as { processes: Map<string, { child?: { pid?: number } }> }).processes.get(id);
		process.kill(live?.child?.pid as number);
	};
	const hang = "setTimeout(() => {}, 30000)";
	const one = manager.start("a1", options(scriptSandbox(hang), { sessionFile: join(root, "a1.jsonl") }));
	const two = manager.start("a2", options(scriptSandbox(hang), { sessionFile: join(root, "a2.jsonl") }));
	await new Promise((resolve) => setImmediate(resolve));
	manager.stop("a1");
	kill("a1");
	assert.equal((await one.done).endReason, "stopped");
	manager.stopAll("quit");
	kill("a2");
	const ended = await two.done;
	assert.equal(ended.status, "stopped");
	assert.equal(ended.endReason, "quit");
	assert.deepEqual(calls.filter((c) => c.startsWith("ended")), ["ended a1 stopped stopped", "ended a2 stopped quit"]);
});

test("a run stopped explicitly stays stopped when Pi quits before it exits", async () => {
	const manager = new SubagentManager(() => {});
	const run = manager.start("a1", options(scriptSandbox("setTimeout(() => {}, 30000)"), { sessionFile: join(root, "a1.jsonl") }));
	await new Promise((resolve) => setImmediate(resolve));
	manager.stop("a1");
	manager.stopAll("quit");
	const live = (manager as unknown as { processes: Map<string, { child?: { pid?: number } }> }).processes.get("a1");
	process.kill(live?.child?.pid as number);
	assert.equal((await run.done).endReason, "stopped");
});

test("a journal that throws does not break the run", async () => {
	const boom = () => {
		throw new Error("disk full");
	};
	const manager = new SubagentManager(() => {}, { started: boom, activity: boom, ended: boom });
	const errors: unknown[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => errors.push(args);
	try {
		const run = manager.start("a1", options(scriptSandbox(prints(toolLine(1))), { sessionFile: join(root, "a1.jsonl") }));
		assert.equal((await run.done).status, "done");
	} finally {
		console.error = original;
	}
	assert.equal(errors.length, 3);
});

test("the run carries the record's sandboxRunId from the start", async () => {
	const seen: (string | undefined)[] = [];
	const manager = new SubagentManager(() => {}, { started: (run) => seen.push(run.sandboxRunId), activity: () => {}, ended: () => {} });
	const run = manager.start(
		"a1",
		options(scriptSandbox(""), { sessionFile: "/work/.pstack/sessions/a1.jsonl", record: { kind: "own", sandboxRunId: "a1-0123abcd", sandboxStart: "c".repeat(40), checkout: root } }),
	);
	assert.equal(run.sandboxRunId, "a1-0123abcd");
	assert.deepEqual(seen, ["a1-0123abcd"]);
	await run.done;
});

/** A container that records the in-place calls it gets. */
function inPlaceContainer(calls: string[]): Sandbox {
	return {
		mode: "container",
		startInPlace: async (_mainRoot: string, _cwd: string, id: string) => (calls.push(`start ${id}`), `/work/runs/${id}/sub`),
		finishInPlace: async (_mainRoot: string, id: string) => (calls.push(`finish ${id}`), [`Applied run ${id}'s changes.`]),
		startOf: (id: string) => (id.startsWith("a1-") ? "d".repeat(40) : undefined),
		checkoutOf: () => "/host/repo",
	} as unknown as Sandbox;
}

test("a new in-place run gets a fresh sandbox run id and starts its tree", async () => {
	const calls: string[] = [];
	const place = await inPlaceRun(inPlaceContainer(calls), "/host/repo", "/host/repo/sub", "a1");
	assert.match(place.sandboxRunId, /^a1-[0-9a-f]{8}$/);
	assert.equal(place.runCwd, `/work/runs/${place.sandboxRunId}/sub`);
	assert.deepEqual(calls, [`start ${place.sandboxRunId}`]);
	assert.deepEqual(await place.bringBack(), [`Applied run ${place.sandboxRunId}'s changes.`]);
});

test("a continued in-place run reuses its sandbox run id and tree and never calls startInPlace", async () => {
	const calls: string[] = [];
	const place = await inPlaceRun(inPlaceContainer(calls), "/host/repo", "/work/runs/a1-0123abcd/sub", "a1", "a1-0123abcd");
	assert.equal(place.sandboxRunId, "a1-0123abcd");
	assert.equal(place.runCwd, "/work/runs/a1-0123abcd/sub");
	assert.deepEqual(calls, [], "startInPlace would delete the run's refs");
	assert.deepEqual(await place.bringBack(), ["Applied run a1-0123abcd's changes."]);
	assert.deepEqual(calls, ["finish a1-0123abcd"]);
	// The recorded cwd must be in that run's own tree.
	await assert.rejects(inPlaceRun(inPlaceContainer(calls), "/host/repo", "/work/runs/a2-0123abcd", "a1", "a1-0123abcd"), /not in run a1-0123abcd's tree/);
});
