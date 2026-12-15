// The time left of one run, from what its agent says, its pace and earlier runs.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { estimateFrom, kindOf, leftText, runLeft, Timings, type Timing } from "../extensions/pstack/estimate.ts";
import type { SubagentRun } from "../extensions/pstack/runner.ts";

const MIN = 60_000;
const dir = mkdtempSync(join(tmpdir(), "pstack-estimate-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `${files++}`, "timings.jsonl");

/** A run that started at 0 and has made `turns` turns, one a minute. */
const run = (turns: number, over: Partial<SubagentRun> = {}): SubagentRun =>
	({ id: "a1", label: "l", agent: "general", cwd: ".", background: true, status: "running", startedAt: 0, turnAt: turns * MIN, cost: 0, turns, output: "", stderr: "", model: "m", done: Promise.resolve(undefined as never), ...over }) as SubagentRun;
const says = (turn: number, min: number, max: number) => ({ turn, min, max });
const past = (rows: Partial<Timing>[]): Timings => {
	const timings = new Timings(undefined);
	for (const row of rows) timings.add({ kind: "own:bug-fix", model: "m", turns: 10, ms: 10 * MIN, ...row });
	return timings;
};
const none = past([]);

test("the turns an agent says are left become time by the run's own pace, and count down", () => {
	const r = run(4, { estimates: [says(4, 10, 20)] });
	assert.deepEqual(runLeft(r, none, 4 * MIN), { low: 10 * MIN, high: 20 * MIN });
	assert.deepEqual(runLeft(r, none, 6 * MIN), { low: 8 * MIN, high: 18 * MIN }, "during a long turn");
	assert.deepEqual(runLeft(run(7, { estimates: [says(4, 10, 20)] }), none, 7 * MIN), { low: 7 * MIN, high: 17 * MIN }, "three turns later");
	assert.deepEqual(runLeft(run(5, { estimates: [says(4, 10, 20), says(5, 30, 40)] }), none, 5 * MIN), { low: 30 * MIN, high: 40 * MIN }, "the newest counts");
});

test("a run past its estimate takes longer than expected, after a minute of grace", () => {
	const r = run(4, { estimates: [says(4, 1, 2)] });
	assert.deepEqual(runLeft(r, none, 6.5 * MIN), { low: 0, high: 0 });
	assert.equal(runLeft(r, none, 7.5 * MIN), "overdue");
});

test("without a pace or an estimate it is still estimating, and after ten turns nothing is said", () => {
	assert.equal(runLeft(run(0, { turnAt: undefined }), none, MIN), "estimating");
	assert.equal(runLeft(run(2, { estimates: [says(1, 5, 9)] }), none, 2 * MIN), "estimating");
	assert.equal(runLeft(run(9), none, 9 * MIN), "estimating");
	assert.equal(runLeft(run(10), none, 10 * MIN), undefined);
	assert.equal(runLeft(run(4, { status: "done", estimates: [says(4, 1, 2)] }), none, 4 * MIN), undefined);
});

test("the pace of earlier runs of the kind and model counts as five turns", () => {
	const step = { text: "s", playbook: "bug-fix" };
	const slow = past([{ ms: 30 * MIN }, { ms: 30 * MIN }, { ms: 30 * MIN }]);
	// (1 turn of 1 min + 5 turns of 3 min) / 6
	const left = runLeft(run(1, { step, estimates: [says(1, 6, 12)] }), slow, MIN) as { low: number; high: number };
	assert.equal(Math.round(left.low / MIN), 16);
	assert.equal(Math.round(left.high / MIN), 32);
	assert.equal(runLeft(run(1, { step, model: "other", estimates: [says(1, 6, 12)] }), slow, MIN), "estimating", "another model's pace says nothing");
});

test("estimates that ran short before are stretched by the median, within limits", () => {
	const r = run(5, { step: { text: "s", playbook: "bug-fix" }, estimates: [says(5, 10, 20)] });
	assert.deepEqual(runLeft(r, past([{ ratio: 2 }, { ratio: 2 }]), 5 * MIN), { low: 10 * MIN, high: 20 * MIN }, "two runs are too few");
	assert.deepEqual(runLeft(r, past([{ ratio: 1 }, { ratio: 2 }, { ratio: 9 }]), 5 * MIN), { low: 20 * MIN, high: 40 * MIN });
	assert.deepEqual(runLeft(r, past([{ ratio: 50 }, { ratio: 50 }, { ratio: 50 }]), 5 * MIN), { low: 40 * MIN, high: 80 * MIN });
});

test("a run whose agent gives no range gets the middle half of earlier runs of its kind", () => {
	const rows = [10, 20, 30, 40, 50].map((m) => ({ ms: m * MIN }));
	const step = { text: "s", playbook: "bug-fix" };
	assert.deepEqual(runLeft(run(5, { step }), past(rows), 5 * MIN), { low: 15 * MIN, high: 35 * MIN });
	assert.deepEqual(runLeft(run(30, { step }), past(rows), 30 * MIN), { low: 0, high: 10 * MIN });
	assert.equal(runLeft(run(45, { step }), past(rows), 45 * MIN), "overdue");
	assert.equal(runLeft(run(5), past(rows.map((row) => ({ ...row, kind: "own:general" }))), 5 * MIN), "estimating", "general runs have nothing in common");
});

test("what an agent says is read strictly, and a big change keeps its reason", () => {
	assert.deepEqual(estimateFrom({ turns_left_min: 5, turns_left_max: 9 }, 3), { turn: 3, min: 5, max: 9 });
	assert.deepEqual(estimateFrom({ turns_left_min: 9, turns_left_max: 5 }, 3), { turn: 3, min: 5, max: 9 });
	assert.deepEqual(estimateFrom({ turns_left_max: 5 }, 3), { turn: 3, min: 5, max: 5 });
	for (const bad of [{}, { turns_left_min: -1 }, { turns_left_max: "9" }, { turns_left_min: Number.NaN }]) assert.equal(estimateFrom(bad, 3), undefined);
	assert.equal(estimateFrom({ turns_left_max: 1e9 }, 3)?.max, 1000);
	const first = { turn: 3, min: 10, max: 10 };
	const up = estimateFrom({ turns_left_min: 20, turns_left_max: 20, estimate_note: "cause is in\n two modules" }, 5, first);
	assert.deepEqual([up?.trend, up?.note], ["up", "cause is in two modules"]);
	assert.equal(estimateFrom({ turns_left_min: 1, turns_left_max: 1, estimate_note: "simple" }, 5, first)?.trend, "down");
	assert.deepEqual(estimateFrom({ turns_left_min: 8, turns_left_max: 8, estimate_note: "as planned" }, 5, first), { turn: 5, min: 8, max: 8 });
});

test("the time reads as a short range", () => {
	const text = (low: number, high: number) => leftText({ low: low * MIN, high: high * MIN });
	assert.equal(text(0, 0.5), "under 1 min left");
	assert.equal(text(0, 3), "~1–3 min left");
	assert.equal(text(4.6, 5.2), "~5 min left");
	assert.equal(text(14, 26), "~15–25 min left");
	assert.equal(text(8, 13), "~8–15 min left");
	assert.equal(text(40, 85), "~40–85 min left");
	assert.equal(text(40, 130), "~40 min–2 h left");
	assert.equal(text(80, 160), "~1.5–2.5 h left");
	assert.equal(text(115, 125), "~2 h left");
	assert.equal(leftText("estimating"), "estimating…");
	assert.equal(leftText("overdue"), "taking longer than expected");
	assert.equal(leftText(undefined), undefined);
});

test("a finished run is kept with its error, and no text of its task", async () => {
	const file = newFile();
	const timings = new Timings(file);
	const listeners: (() => void)[] = [];
	const runs: SubagentRun[] = [];
	const ended = (over: Partial<SubagentRun>) => {
		const r = run(20, { status: "done", endedAt: 21 * MIN, label: "secret label", cwd: "C:/secret", ...over });
		r.done = Promise.resolve(r);
		runs.push(r);
	};
	timings.watch({ runs, subscribe: (l) => (listeners.push(l), () => {}) });
	// 16 turns left of 8 said, then 10 left of 5 said.
	ended({ step: { text: "secret step", playbook: "Bug fix" }, estimates: [says(4, 6, 10), says(10, 5, 5)] });
	ended({ status: "failed" });
	ended({ status: "stopped" });
	for (const notify of [...listeners, ...listeners]) notify();
	await new Promise((resolve) => setImmediate(resolve));
	const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(lines, [{ kind: "own:bug-fix", model: "m", turns: 20, ms: 21 * MIN, ratio: 2 }]);
	assert.doesNotMatch(readFileSync(file, "utf8"), /secret/);
});

test("the pause between two runs of a story is kept, not one between two reviewers side by side", () => {
	const timings = new Timings(undefined);
	const runs = [run(1, { story: "s", stage: "impl", status: "done", endedAt: 5 * MIN })];
	let notify = () => {};
	timings.watch({ runs, subscribe: (l) => ((notify = l), () => {}) });
	for (const id of ["r1", "r2"]) runs.push(run(1, { id, story: "s", stage: "impl-review", startedAt: 7 * MIN }));
	notify();
	assert.equal(timings.gap(), 2 * MIN);
	assert.equal(timings.count, 1);
});

test("the history is read again by the next Pi, skips broken lines and stays short", () => {
	const file = newFile();
	const first = new Timings(file);
	for (let i = 1; i <= 1001; i++) first.add({ kind: "step:code", model: "m", turns: 1, ms: i * MIN });
	appendFileSync(file, 'not json\n{"kind":5}\n{"kind":"step:code","turns":1,"ms":-4}\n');
	const second = new Timings(file);
	assert.equal(second.count, 500);
	assert.equal(second.step("code"), first.step("code"));
	second.add({ kind: "step:code", model: "m", turns: 1, ms: MIN });
	assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 501);
});

test("a history that cannot be written is logged once, and the estimates go on", () => {
	const log: string[] = [];
	const blocked = newFile();
	new Timings(blocked).add({ kind: "step:code", model: "m", turns: 1, ms: MIN });
	const timings = new Timings(join(blocked, "below-a-file.jsonl"), (line) => log.push(line));
	timings.add({ kind: "step:code", model: "m", turns: 1, ms: MIN });
	timings.add({ kind: "step:code", model: "m", turns: 1, ms: MIN });
	assert.equal(timings.step("code"), MIN);
	assert.equal(log.length, 1);
});

test("a run's kind is its step in an epic, else its playbook, else its agent", () => {
	assert.equal(kindOf(run(1, { role: "code-writer", stage: "code" })), "step:code");
	assert.equal(kindOf(run(1, { role: "rubber-duck-openai", stage: "duck" })), "own:rubber-duck-openai");
	assert.equal(kindOf(run(1, { step: { text: "s", playbook: "Bug fix" } })), "own:bug-fix");
	assert.equal(kindOf(run(1, { agent: "researcher" })), "own:researcher");
});
