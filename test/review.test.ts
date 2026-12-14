import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding, ReviewResult } from "../extensions/pstack/results.ts";
import { normalizeReview, type Rerun } from "../extensions/pstack/review.ts";

const blocker = (over: Partial<Finding> = {}): Finding => ({
	title: "bad thing",
	severity: "blocker",
	proven: true,
	...over,
});
const result = (...findings: Finding[]): ReviewResult => ({ verdict: "fail", findings });
const neverRerun: Rerun = async () => {
	throw new Error("rerun should not be called");
};

test("unproven fail becomes pass", async () => {
	const r = await normalizeReview(result(blocker({ proven: false })), true, "/tmp", neverRerun);
	assert.equal(r.verdict, "pass");
	assert.equal(r.blockers.length, 0);
	assert.equal(r.notes.length, 1);
	assert.deepEqual(r.downgraded, ["bad thing"]);
});

test("rerun keeps a reproduced failure", async () => {
	const rerun: Rerun = async () => ({ code: 1, output: "boom", timedOut: false });
	const r = await normalizeReview(result(blocker({ command: "npm test" })), true, "/tmp", rerun);
	assert.equal(r.verdict, "fail");
	assert.equal(r.blockers.length, 1);
	assert.deepEqual(r.downgraded, []);
});

test("rerun keeps a finding whose output has the excerpt", async () => {
	const rerun: Rerun = async () => ({ code: 0, output: "got WRONG value", timedOut: false });
	const r = await normalizeReview(
		result(blocker({ command: "x", excerpt: "WRONG value" })),
		true,
		"/tmp",
		rerun,
	);
	assert.equal(r.verdict, "fail");
});

test("rerun drops a finding that passes", async () => {
	const rerun: Rerun = async () => ({ code: 0, output: "all fine", timedOut: false });
	const r = await normalizeReview(
		result(blocker({ command: "npm test", excerpt: "FAIL" })),
		true,
		"/tmp",
		rerun,
	);
	assert.equal(r.verdict, "pass");
	assert.deepEqual(r.downgraded, ["bad thing"]);
	assert.equal(r.notes.length, 1);
});

test("timed-out rerun downgrades", async () => {
	const rerun: Rerun = async () => ({ code: null, output: "", timedOut: true });
	const r = await normalizeReview(result(blocker({ command: "sleep" })), true, "/tmp", rerun);
	assert.equal(r.verdict, "pass");
	assert.deepEqual(r.downgraded, ["bad thing"]);
});

test("proven blocker without command is downgraded in a rerun stage", async () => {
	const r = await normalizeReview(result(blocker()), true, "/tmp", neverRerun);
	assert.equal(r.verdict, "pass");
});

test("thermo needs location and change", async () => {
	const partial = await normalizeReview(result(blocker({ location: "a.ts:1" })), false, "/tmp", neverRerun);
	assert.equal(partial.verdict, "pass");
	const full = await normalizeReview(
		result(blocker({ location: "a.ts:1", change: "remove it" })),
		false,
		"/tmp",
		neverRerun,
	);
	assert.equal(full.verdict, "fail");
});

test("notes pass through to notes", async () => {
	const r = await normalizeReview(
		result({ title: "nit", severity: "note", proven: false }),
		true,
		"/tmp",
		neverRerun,
	);
	assert.equal(r.notes.length, 1);
	assert.deepEqual(r.downgraded, []);
});

test("a finding command that would merge or delete a remote branch is refused, never run, and becomes a note", async () => {
	const finding = blocker({ title: "branch survives", command: "git push origin --delete pstack/s1-a3 ; test -n x" });
	const r = await normalizeReview(result(finding), true, "/tmp", neverRerun);
	assert.equal(r.verdict, "pass");
	assert.equal(r.notes.length, 1);
	assert.equal(r.downgraded.length, 1);
	assert.match(r.downgraded[0], /branch survives \(command refused: git push/);
});

test("a rerun proves a blocker only by failing the way the reviewer quoted, and not by a missing command or a kill", async () => {
	const cases: [Partial<Finding>, { code: number | null; output: string }, boolean][] = [
		[{ excerpt: "1 failing" }, { code: 1, output: "1 failing" }, true],
		[{ excerpt: "1 failing" }, { code: 1, output: "SyntaxError somewhere else" }, false],
		[{}, { code: 127, output: "bash: npm-run: command not found" }, false],
		[{}, { code: 126, output: "permission denied" }, false],
		[{}, { code: null, output: "spawn error" }, false],
		[{}, { code: 2, output: "2 failing" }, true],
	];
	for (const [over, run, proven] of cases) {
		const r = await normalizeReview(result(blocker({ command: "npm test", ...over })), true, "/tmp", async () => ({ ...run, timedOut: false }));
		assert.equal(r.verdict, proven ? "fail" : "pass", JSON.stringify([over, run]));
	}
});

test("normalizeReview without rerun proves by location", async () => {
	const located = await normalizeReview(result(blocker({ command: "npm test", location: "a.ts:1", change: "remove it" })), false, "/tmp", neverRerun);
	assert.equal(located.verdict, "fail");
	const commandOnly = await normalizeReview(result(blocker({ command: "npm test" })), false, "/tmp", neverRerun);
	assert.equal(commandOnly.verdict, "pass");
	assert.deepEqual(commandOnly.downgraded, ["bad thing"]);
});
