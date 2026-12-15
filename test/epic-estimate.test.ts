// The time left of a story and of an epic, from their remaining steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { epicLeft, storyLeft } from "../extensions/pstack/epic-estimate.ts";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { Timings } from "../extensions/pstack/estimate.ts";
import type { SubagentRun } from "../extensions/pstack/runner.ts";
import { DEFAULT_STEPS, type Steps } from "../extensions/pstack/steps.ts";
import { SMALL } from "./workflow-helpers.ts";

const MIN = 60_000;
const NOW = 1000 * MIN;
const story = (id: string, stage: string, over: Partial<StoryState> = {}, dependsOn: string[] = []): StoryState =>
	({ spec: { id, title: id, acceptance: [], dependsOn }, wave: 1, stage, rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [], plan: { proofMethod: "local", proofDetail: "" }, ...over }) as unknown as StoryState;
const epic = (stories: StoryState[], over: Partial<EpicState> = {}, steps: Steps = SMALL): EpicState => ({
	...startEpic("e", "epic", 0, steps),
	phase: "running",
	approved: true,
	order: stories.map((s) => s.spec.id),
	stories: Object.fromEntries(stories.map((s) => [s.spec.id, s])),
	...over,
});
const history = (steps: Record<string, number>, gap?: number): Timings => {
	const timings = new Timings(undefined);
	for (const [id, minutes] of Object.entries(steps)) timings.add({ kind: `step:${id}`, turns: 5, ms: minutes * MIN });
	if (gap !== undefined) for (let i = 0; i < 3; i++) timings.add({ kind: "gap", turns: 0, ms: gap * MIN });
	return timings;
};
const live = (over: Partial<SubagentRun>): SubagentRun =>
	({ id: "a1", role: "r", model: "m", status: "running", startedAt: NOW, turns: 5, turnAt: NOW, turnMs: [MIN, MIN, MIN, MIN, MIN], ...over }) as SubagentRun;
const TIMES = history({ plan: 5, code: 10, review: 4, proof: 6 });
const minutes = (left: { low: number; high: number } | undefined) => left && [left.low / MIN, left.high / MIN];

test("a story takes its remaining steps once, and at most one more round of each check", () => {
	// Low: 5 + 10 + 4 + 6. High: lint fails (code), the review fails (code, review), the proof fails (code, proof).
	assert.deepEqual(minutes(storyLeft(epic([story("s", "plan")]), "s", [], TIMES, NOW)), [25, 25 + 10 + 14 + 16]);
	assert.deepEqual(minutes(storyLeft(epic([story("s", "proof")]), "s", [], TIMES, NOW)), [6, 6 + 16]);
	assert.deepEqual(minutes(storyLeft(epic([story("s", "pr")]), "s", [], TIMES, NOW)), [0, 0]);
});

test("the pause before each later step is added", () => {
	assert.deepEqual(minutes(storyLeft(epic([story("s", "proof")]), "s", [], history({ code: 10, proof: 6 }, 2), NOW)), [6 + 2, 8 + 16 + 4]);
});

test("a fix for a later step goes straight back to it", () => {
	assert.deepEqual(minutes(storyLeft(epic([story("s", "code", { fixFor: "proof" })]), "s", [], TIMES, NOW)), [16, 16 + 16]);
});

test("a story past its plan whose proof is skipped, or that is not risky, has no such step", () => {
	const skipped = story("s", "review", { plan: { proofMethod: "none", proofDetail: "docs only" } as never });
	assert.deepEqual(minutes(storyLeft(epic([skipped]), "s", [], TIMES, NOW)), [4, 4 + 14]);
	const last = (risky: boolean) => minutes(storyLeft(epic([story("s", "thermo", { risky })], {}, DEFAULT_STEPS), "s", [], history({ thermo: 3, interrogate: 7, code: 10 }), NOW))?.[0];
	assert.deepEqual([last(false), last(true)], [3, 10]);
});

test("the running step uses its run's own time", () => {
	const state = epic([story("s", "review", { running: ["a1"] })]);
	const estimate = live({ story: "s", stage: "review", startedAt: NOW - 5 * MIN, estimates: [{ turn: 5, at: NOW, min: 1, max: 3 }] });
	assert.deepEqual(minutes(storyLeft(state, "s", [estimate], TIMES, NOW)), [1 + 6, 3 + 6 + 14 + 16]);
	const silent = live({ story: "s", stage: "review", startedAt: NOW - 3 * MIN, turns: 1 });
	assert.deepEqual(minutes(storyLeft(state, "s", [silent], TIMES, NOW))?.[0], 1 + 6);
	const late = live({ story: "s", stage: "review", startedAt: NOW - 30 * MIN, turns: 1 });
	assert.deepEqual(minutes(storyLeft(state, "s", [late], TIMES, NOW))?.[0], 6);
	assert.deepEqual(minutes(storyLeft(epic([story("s", "code", { testsPending: true })]), "s", [], TIMES, NOW))?.[0], 4 + 6, "the code is written; its tests run");
});

test("a step that never ran takes as long as the others do, and with no history nothing is said", () => {
	assert.deepEqual(minutes(storyLeft(epic([story("s", "proof")]), "s", [], history({ code: 10 }), NOW)), [10, 30]);
	assert.equal(storyLeft(epic([story("s", "proof")]), "s", [], history({}), NOW), undefined);
});

test("a settled or stuck story has no time left to show", () => {
	for (const stage of ["done", "stuck", "dropped", "blocked"]) assert.equal(storyLeft(epic([story("s", stage)]), "s", [], TIMES, NOW), undefined, stage);
});

test("an epic runs its stories side by side, after those they need", () => {
	const at = (stories: StoryState[], parallel = 3, over: Partial<EpicState> = {}) => minutes(epicLeft(epic(stories, over), parallel, [], TIMES, NOW));
	assert.equal(at([story("a", "proof"), story("b", "proof")])?.[0], 6);
	assert.equal(at([story("a", "proof"), story("b", "proof")], 1)?.[0], 12);
	assert.equal(at([story("b", "proof", {}, ["a"]), story("a", "review")])?.[0], 10 + 6, "the order in the list does not matter");
	assert.equal(at([story("a", "done"), story("b", "proof", {}, ["a"])])?.[0], 6);
	assert.equal(at([story("a", "stuck"), story("b", "proof")])?.[0], 6);
	assert.equal(at([story("a", "done")]), undefined);
	assert.equal(at([story("a", "proof")], 3, { phase: "done" }), undefined);
	assert.equal(at([]), undefined);
	assert.equal(at([story("a", "proof")], 3, { order: ["gone", "a"] })?.[0], 6, "an id with no story is passed over");
});

test("an epic's later project steps count, and the curator after the stories", () => {
	const times = history({ issues: 2, curator: 3, spec: 50, split: 50, "spec-review": 50, code: 1 });
	const state = (phase: string, stage = "pr") => epic([story("a", stage)], { phase }, DEFAULT_STEPS);
	const low = (phase: string, runs: SubagentRun[] = []) => minutes(epicLeft(state(phase), 3, runs, times, NOW))?.[0];
	assert.equal(low("awaiting-approval"), 2 + 3);
	assert.equal(low("issues"), 2 + 3);
	assert.equal(low("running"), 3);
	const done = epic([story("a", "done")], { phase: "curate" }, DEFAULT_STEPS);
	assert.deepEqual(minutes(epicLeft(done, 3, [live({ stage: "curator", startedAt: NOW - MIN, turns: 1 })], times, NOW)), [2, 2]);
});
