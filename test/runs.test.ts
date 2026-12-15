import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Owner } from "../extensions/pstack/owners.ts";
import {
	claimBringBack,
	claimRun,
	cutOff,
	hostSessionFile,
	loadRuns,
	prune,
	type RunRecord,
	SANDBOX_SESSIONS_DIR,
	updateRuns,
} from "../extensions/pstack/runs.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pstack-runs-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const now = 1_000_000_000_000;
const agents = new Set(["implementer", "duck"]);
const dead: Owner = { instance: "gone", pid: 1 };
const live: Owner = { instance: "here", pid: 2 };
const me: Owner = { instance: "me", pid: 3 };
const aliveIfLive = (o: Owner): boolean => o.instance === live.instance;

const runsFile = (): string => join(root, ".pi", "pstack", "runs.json");

function record(id: string, over: Partial<RunRecord> = {}): RunRecord {
	return {
		id,
		kind: "own",
		label: `run ${id}`,
		agent: "implementer",
		readonly: false,
		readonlyHelper: false,
		background: true,
		cwd: root,
		sessionFile: hostSessionFile(root, id),
		owner: dead,
		state: "running",
		startedAt: now - 1000,
		lastActivity: now - 500,
		...over,
	};
}

function writeRuns(entries: unknown): void {
	mkdirSync(join(root, ".pi", "pstack"), { recursive: true });
	writeFileSync(runsFile(), JSON.stringify(entries));
}

test("loadRuns on a missing file returns no runs and drops nothing", () => {
	assert.deepEqual(loadRuns(root, agents), { runs: [], dropped: [] });
});

test("loadRuns keeps a host session file and a sandbox session file", () => {
	const host = record("h");
	const sandbox = record("s", { sessionFile: `${SANDBOX_SESSIONS_DIR}/s.jsonl` });
	writeRuns([host, sandbox]);
	assert.deepEqual(loadRuns(root, agents), { runs: [host, sandbox], dropped: [] });
});

test(
	"loadRuns matches the host sessions folder without regard to case on Windows",
	{ skip: process.platform !== "win32" },
	() => {
		const upper = record("u", { sessionFile: hostSessionFile(root.toUpperCase(), "u") });
		writeRuns([upper]);
		assert.deepEqual(loadRuns(root, agents), { runs: [upper], dropped: [] });
	},
);

test("loadRuns drops a record whose session file is outside the sessions folders", () => {
	writeRuns([
		record("ok"),
		record("passwd", { sessionFile: "/etc/passwd" }),
		record("etc", { sessionFile: "/etc/etc.jsonl" }),
		record("up", { sessionFile: `${root}/.pi/pstack/sessions/../up.jsonl` }),
		record("sub", { sessionFile: join(root, ".pi", "pstack", "sessions", "deeper", "sub.jsonl") }),
		record("folder", { sessionFile: join(root, ".pi", "pstack", "sessions") }),
		record("relative", { sessionFile: ".pi/pstack/sessions/relative.jsonl" }),
		record("sandbox-up", { sessionFile: `${SANDBOX_SESSIONS_DIR}/../sandbox-up.jsonl` }),
		record("sandbox-sub", { sessionFile: `${SANDBOX_SESSIONS_DIR}/deeper/sandbox-sub.jsonl` }),
	]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(
		runs.map((r) => r.id),
		["ok"],
	);
	assert.deepEqual(dropped, ["passwd", "etc", "up", "sub", "folder", "relative", "sandbox-up", "sandbox-sub"]);
});

test("loadRuns drops a sandbox session file whose name holds backslashes", () => {
	writeRuns([record("bs", { sessionFile: `${SANDBOX_SESSIONS_DIR}/..\\..\\..\\Users\\x\\bs.jsonl` })]);
	assert.deepEqual(loadRuns(root, agents), { runs: [], dropped: ["bs"] });
});

test("loadRuns drops a session file not named after its id", () => {
	writeRuns([
		record("host", { sessionFile: hostSessionFile(root, "other") }),
		record("sandbox", { sessionFile: `${SANDBOX_SESSIONS_DIR}/other.jsonl` }),
	]);
	assert.deepEqual(loadRuns(root, agents), { runs: [], dropped: ["host", "sandbox"] });
});

test("loadRuns drops an id that is not a plain token", () => {
	const ids = ["..", ".", "a..b", "a/b", "a\\b", ""];
	writeRuns(ids.map((id) => record(id, { sessionFile: `${SANDBOX_SESSIONS_DIR}/${id}.jsonl` })));
	assert.deepEqual(loadRuns(root, agents), { runs: [], dropped: ids });
});

test("loadRuns drops an unknown agent and an unknown state", () => {
	writeRuns([record("ok"), record("stranger", { agent: "stranger" }), { ...record("odd"), state: "paused" }]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(
		runs.map((r) => r.id),
		["ok"],
	);
	assert.deepEqual(dropped, ["stranger", "odd"]);
});

test("loadRuns drops an unknown kind and fields of the wrong type", () => {
	writeRuns([
		{ ...record("kind"), kind: "ghost" },
		{ ...record("pid"), owner: { instance: "x", pid: "7" } },
		{ ...record("bg"), background: "yes" },
		{ ...record("model"), model: 5 },
		{ ...record("ended"), endedAt: "later" },
		"not a record",
	]);
	assert.deepEqual(loadRuns(root, agents), {
		runs: [],
		dropped: ["kind", "pid", "bg", "model", "ended", "#5"],
	});
});

test("loadRuns on a file that is not a JSON array returns no runs and does not rewrite it", () => {
	for (const text of ['[{"id":', '{"id":"x"}']) {
		mkdirSync(join(root, ".pi", "pstack"), { recursive: true });
		writeFileSync(runsFile(), text);
		assert.deepEqual(loadRuns(root, agents), { runs: [], dropped: ["runs.json"] });
		assert.equal(readFileSync(runsFile(), "utf8"), text);
	}
});

test("updateRuns writes the changed list and drops tampered entries", () => {
	writeRuns([record("a"), record("bad", { agent: "stranger" })]);
	const next = updateRuns(root, agents, (runs) => [...runs, record("b")]);
	assert.deepEqual(
		next.map((r) => r.id),
		["a", "b"],
	);
	assert.deepEqual(loadRuns(root, agents), { runs: next, dropped: [] });
});

test("cutOff lists a running record with a dead owner and not one with a live owner", () => {
	const runs = [
		record("dead", { owner: dead }),
		record("live", { owner: live }),
		record("cut", { state: "cut-off", owner: live }),
		record("done", { state: "finished", owner: dead, endedAt: now }),
		record("gone", { state: "dismissed", owner: dead, endedAt: now }),
	];
	assert.deepEqual(
		cutOff(runs, aliveIfLive).map((r) => r.id),
		["dead", "cut"],
	);
});

test("claimRun: two claims on one cut-off run, one wins", () => {
	writeRuns([record("a", { state: "cut-off" }), record("b", { state: "cut-off" })]);
	const first = claimRun(root, agents, "a", me, aliveIfLive);
	assert.equal(first?.state, "running");
	assert.deepEqual(first?.owner, me);
	const other: Owner = { instance: "other", pid: 4 };
	const alive = (o: Owner): boolean => o.instance === me.instance;
	assert.equal(claimRun(root, agents, "a", other, alive), undefined);
	const saved = loadRuns(root, agents).runs;
	assert.deepEqual(saved.find((r) => r.id === "a")?.owner, me);
	assert.equal(saved.find((r) => r.id === "b")?.state, "cut-off");
});

test("claimRun takes a running run whose owner is dead", () => {
	writeRuns([record("a", { owner: dead })]);
	assert.deepEqual(claimRun(root, agents, "a", me, aliveIfLive)?.owner, me);
});

test("claimRun refuses a running run whose owner is alive", () => {
	writeRuns([record("a", { owner: live })]);
	const before = readFileSync(runsFile(), "utf8");
	assert.equal(claimRun(root, agents, "a", me, aliveIfLive), undefined);
	assert.equal(readFileSync(runsFile(), "utf8"), before);
});

test("claimRun refuses a finished, dismissed or unknown run", () => {
	writeRuns([
		record("done", { state: "finished", endedAt: now }),
		record("gone", { state: "dismissed", endedAt: now }),
	]);
	for (const id of ["done", "gone", "missing"]) assert.equal(claimRun(root, agents, id, me, aliveIfLive), undefined);
});

test("prune keeps an own record 6 days after it ended and removes it after 8; keeps a role record until its epic is done", () => {
	const recent = record("recent", { state: "finished", endedAt: now - 6 * DAY });
	const old = record("old", { state: "dismissed", endedAt: now - 8 * DAY });
	const oldDuck = record("duck", { kind: "duck", agent: "duck", state: "finished", endedAt: now - 8 * DAY });
	const oldRunning = record("running", { state: "running", startedAt: now - 9 * DAY });
	const roleOpen = record("role-open", { kind: "role", epic: "open", state: "finished", endedAt: now - 30 * DAY });
	const roleDone = record("role-done", { kind: "role", epic: "done", state: "finished", endedAt: now - DAY });
	const epicDone = (slug: string): boolean => slug === "done";
	const { keep, remove } = prune([recent, old, oldDuck, oldRunning, roleOpen, roleDone], now, epicDone);
	assert.deepEqual(
		keep.map((r) => r.id),
		["recent", "running", "role-open"],
	);
	assert.deepEqual(
		remove.map((r) => r.id),
		["old", "duck", "role-done"],
	);
});

test("loadRuns keeps sandboxRunId a3-0123abcd on record a3 and drops a3-xyz or a4-0123abcd", () => {
	writeRuns([
		record("a3", { sandboxRunId: "a3-0123abcd" }),
		record("a4", { sandboxRunId: "a4-xyz" }),
		record("a5", { sandboxRunId: "a4-0123abcd" }),
		{ ...record("a6"), sandboxRunId: 7 },
	]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(dropped, [], "the field is dropped, not the record");
	assert.deepEqual(
		runs.map((r) => [r.id, r.sandboxRunId]),
		[
			["a3", "a3-0123abcd"],
			["a4", undefined],
			["a5", undefined],
			["a6", undefined],
		],
	);
	assert.ok(!("sandboxRunId" in runs[1]));
});

test("loadRuns keeps bringBackPending only when it is true; any other value drops the field, not the record", () => {
	writeRuns([record("a1", { state: "finished", bringBackPending: true }), ...[false, "yes", 1, null].map((v, i) => ({ ...record(`b${i}`), bringBackPending: v }))]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(dropped, []);
	assert.deepEqual(runs.map((r) => ["bringBackPending" in r, r.bringBackPending]), [[true, true], ...Array(4).fill([false, undefined])]);
});

test("prune never removes a record whose work has not come back", () => {
	const old = { endedAt: now - 30 * DAY };
	const runs = [record("a1", { state: "finished", ...old, bringBackPending: true }), record("a2", { state: "dismissed", ...old, bringBackPending: true }), record("a3", { state: "finished", ...old })];
	assert.deepEqual(prune(runs, now, () => true).remove.map((r) => r.id), ["a3"]);
});

test("claimBringBack takes only this conversation's ended run under a window that is gone, and only once", () => {
	const waiting = { state: "finished", origin: "conv-1", bringBackPending: true } as const;
	writeRuns([
		record("a1", waiting),
		record("a2", { ...waiting, owner: live }),
		record("a3", { ...waiting, origin: "conv-2" }),
		record("a4", { ...waiting, bringBackPending: undefined }),
		record("a5", { ...waiting, state: "cut-off" }),
	]);
	const alive = (o: Owner): boolean => o.instance !== dead.instance;
	const claim = (id: string) => claimBringBack(root, agents, id, "conv-1", me, alive);
	assert.deepEqual(claim("a1")?.owner, me);
	for (const id of ["a1", "a2", "a3", "a4", "a5", "a9"]) assert.equal(claim(id), undefined, id);
});

test("loadRuns keeps a 40-hex sandboxStart and drops any other", () => {
	const sha = "0123456789abcdef0123456789abcdef01234567";
	writeRuns([
		record("a1", { sandboxStart: sha }),
		record("a2", { sandboxStart: sha.toUpperCase() }),
		record("a3", { sandboxStart: sha.slice(1) }),
		record("a4", { sandboxStart: `${sha}0` }),
	]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(dropped, []);
	assert.deepEqual(
		runs.map((r) => r.sandboxStart),
		[sha, undefined, undefined, undefined],
	);
});

test("loadRuns keeps an absolute checkout and drops a relative one", () => {
	writeRuns([record("a1", { checkout: root }), record("a2", { checkout: "repo" }), { ...record("a3"), checkout: ["x"] }]);
	const { runs, dropped } = loadRuns(root, agents);
	assert.deepEqual(dropped, []);
	assert.deepEqual(
		runs.map((r) => r.checkout),
		[root, undefined, undefined],
	);
});
