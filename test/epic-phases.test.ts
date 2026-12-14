import assert from "node:assert/strict";
import { test } from "node:test";
import {
	approve,
	checkSpawn,
	recordExit,
	recordReview,
	recordSpawn,
	startEpic,
	type Effect,
	type EpicState,
} from "../extensions/pstack/epic.ts";
import type { NormalizedReview } from "../extensions/pstack/review.ts";
import { DEFAULT_WORKFLOW, type StageKey, type WorkflowConfig } from "../extensions/pstack/workflow.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import { withoutStep } from "./workflow-helpers.ts";

const NOW = Date.UTC(2026, 11, 12, 9, 30);
const cfg = DEFAULT_WORKFLOW;
const noIssues: WorkflowConfig = withoutStep(DEFAULT_WORKFLOW, "issues");

const passed: NormalizedReview = { verdict: "pass", blockers: [], notes: [], downgraded: [] };
const failed = (title: string): NormalizedReview => ({
	verdict: "fail",
	blockers: [{ title, severity: "blocker", proven: true, location: "spec.md section 2", change: "name the error codes" }],
	notes: [],
	downgraded: [],
});

const notices = (effects: Effect[]): string[] =>
	effects.flatMap((e) => (e.type === "notify" ? [e.text] : []));

let runs = 0;

/** Spawn a stage (asserting checkSpawn allows it), then record its exit with `data`. */
function run(state: EpicState, stage: StageKey, data: unknown, config = cfg) {
	const check = checkSpawn(state, config, stage, undefined, false);
	assert.deepEqual(check, { ok: true }, `${stage} should be allowed`);
	const id = `r${++runs}`;
	return recordExit(recordSpawn(state, stage, undefined, id), config, stage, undefined, id, { stage, data }, NOW);
}

function review(state: EpicState, stage: StageKey, normalized: NormalizedReview, config = cfg) {
	const check = checkSpawn(state, config, stage, undefined, false);
	assert.deepEqual(check, { ok: true }, `${stage} should be allowed`);
	const id = `r${++runs}`;
	return recordReview(recordSpawn(state, stage, undefined, id), config, stage, undefined, id, normalized, NOW);
}

const twoStories = {
	stories: [
		{ id: "a", title: "Schema", acceptance: ["table exists"], dependsOn: [] },
		{ id: "b", title: "API", acceptance: ["endpoint works"], dependsOn: ["a"] },
	],
};

/** An epic that has passed spec review and been split into stories a and b. */
function atApproval(): EpicState {
	let state = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	state = run(state, "spec", { summary: "spec written" }).state;
	state = review(state, "spec-review", passed).state;
	return run(state, "split", twoStories).state;
}

test("epic walks spec to approval", () => {
	let state = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	assert.equal(state.phase, "spec");
	assert.equal(state.approved, false);
	state = run(state, "spec", { summary: "spec written" }).state;
	assert.equal(state.phase, "spec-review");
	state = review(state, "spec-review", passed).state;
	assert.equal(state.phase, "split");
	const split = run(state, "split", twoStories);
	state = split.state;
	assert.equal(state.phase, "awaiting-approval");
	assert.deepEqual(state.order, ["a", "b"]);
	assert.equal(state.stories.a.wave, 1);
	assert.equal(state.stories.b.wave, 2);
	assert.equal(state.stories.a.stage, "impl");
	assert.deepEqual(state.stories.b.spec, twoStories.stories[1]);
	assert.deepEqual(state.running, []);
	assert.ok(notices(split.effects).some((t) => t.includes("approval")));
});

test("story roles refused before approval", () => {
	const check = checkSpawn(atApproval(), cfg, "impl", "a", false);
	assert.equal(check.ok, false);
	assert.ok(!check.ok && check.reason.includes("approval"), JSON.stringify(check));
});

test("auto mode skips the wait", () => {
	const state = atApproval();
	assert.deepEqual(checkSpawn({ ...state, steps: noIssues.steps }, noIssues, "impl", "a", true), { ok: true });
	// With issue tracking on, auto mode lets the issue writer go first and story roles wait for it.
	assert.deepEqual(checkSpawn(state, cfg, "issues", undefined, true), { ok: true });
	const impl = checkSpawn(state, cfg, "impl", "a", true);
	assert.ok(!impl.ok && impl.reason.includes("issues"), JSON.stringify(impl));
	assert.equal(recordSpawn(state, "issues", undefined, "x").phase, "issues");
});

test("spec review fail loops and stops at limit", () => {
	let state = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	const effects: Effect[] = [];
	for (let i = 1; i <= 3; i++) {
		state = run(state, "spec", { summary: `draft ${i}` }).state;
		const out = review(state, "spec-review", failed(`Blocker ${i}`));
		state = out.state;
		effects.push(...out.effects);
		assert.equal(state.rounds.spec, i);
		assert.equal(state.phase, i < 3 ? "spec" : "spec-review");
	}
	const lessons = effects.flatMap((e) => (e.type === "lessons" ? e.entries : []));
	assert.equal(lessons.length, 3);
	assert.deepEqual(lessons[0], {
		date: "2026-12-12",
		epic: "Add login",
		author: "spec-planner",
		reviewer: "spec-reviewer",
		title: "Blocker 1",
		evidence: "spec.md section 2: name the error codes",
	});
	assert.ok(notices(effects).some((t) => t.includes("stuck")));
	const again = checkSpawn(state, cfg, "spec", undefined, true);
	assert.equal(again.ok, false);
	assert.ok(!again.ok && again.reason.includes("stuck"));
	assert.equal(checkSpawn(state, cfg, "spec-review", undefined, true).ok, false);
	// Extra rounds raise the limit.
	assert.deepEqual(checkSpawn({ ...state, extraRounds: { spec: 1 } }, cfg, "spec-review", undefined, false), { ok: true });
});

test("missing result does not consume a round", () => {
	const start = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	const out = recordExit(recordSpawn(start, "spec", undefined, "r1"), cfg, "spec", undefined, "r1", undefined, NOW);
	assert.equal(out.state.phase, "spec");
	assert.equal(out.state.rounds.spec, undefined);
	assert.deepEqual(out.state.running, []);
	assert.ok(notices(out.effects).some((t) => t.includes("no result")));
	assert.deepEqual(checkSpawn(out.state, cfg, "spec", undefined, false), { ok: true });

	const atReview = run(start, "spec", { summary: "spec written" }).state;
	const rev = recordExit(recordSpawn(atReview, "spec-review", undefined, "r2"), cfg, "spec-review", undefined, "r2", undefined, NOW);
	assert.equal(rev.state.phase, "spec-review");
	assert.equal(rev.state.rounds.spec, undefined);
	assert.ok(notices(rev.effects).some((t) => t.includes("no result")));
});

test("a result that does not match its schema changes nothing", () => {
	const start = recordSpawn(startEpic("Add login", "epic", NOW, DEFAULT_STEPS), "spec", undefined, "r1");
	const out = recordExit(start, cfg, "spec", undefined, "r1", { stage: "spec", data: { nope: 1 } }, NOW);
	assert.equal(out.state.phase, "spec");
	assert.ok(notices(out.effects).length > 0);
});

test("tiny starts pre-approved at code", () => {
	const tiny = startEpic("Fix typo in README", "tiny", NOW, DEFAULT_STEPS);
	assert.equal(tiny.phase, "awaiting-approval");
	assert.equal(tiny.approved, true);
	assert.deepEqual(tiny.order, ["s1"]);
	assert.deepEqual(tiny.stories.s1.spec, { id: "s1", title: "Fix typo in README", acceptance: [], dependsOn: [] });
	assert.equal(tiny.stories.s1.stage, "code");
	assert.equal(tiny.stories.s1.wave, 1);
	assert.deepEqual(checkSpawn(tiny, cfg, "code", "s1", false), { ok: true });
	assert.equal(recordSpawn(tiny, "code", "s1", "r1").phase, "running");

	const small = startEpic("Add a flag", "small", NOW, DEFAULT_STEPS);
	assert.equal(small.phase, "awaiting-approval");
	assert.equal(small.approved, false);
	assert.equal(small.stories.s1.stage, "impl");
	// A small epic's approval report is the story and its plan, so the planner and its reviewer run before approval.
	assert.deepEqual(checkSpawn(small, cfg, "impl", "s1", false), { ok: true });
	assert.equal(recordSpawn(small, "impl", "s1", "r2").phase, "awaiting-approval");
	assert.equal(checkSpawn({ ...small, stories: { s1: { ...small.stories.s1, stage: "tests" } } }, cfg, "tests", "s1", false).ok, false);
	assert.equal(approve(small, cfg).phase, "running");
});

test("cycle keeps phase split", () => {
	let state = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	state = run(state, "spec", { summary: "spec written" }).state;
	state = review(state, "spec-review", passed).state;
	const out = run(state, "split", {
		stories: [
			{ id: "a", title: "A", acceptance: [], dependsOn: ["b"] },
			{ id: "b", title: "B", acceptance: [], dependsOn: ["a"] },
		],
	});
	assert.equal(out.state.phase, "split");
	assert.deepEqual(out.state.stories, {});
	assert.ok(notices(out.effects).some((t) => t.includes("cycle")));
	assert.deepEqual(checkSpawn(out.state, cfg, "split", undefined, false), { ok: true });
});

test("approval goes to issues, issues fill numbers, then running", () => {
	const state = atApproval();
	const approved = approve(state, cfg);
	assert.equal(approved.approved, true);
	assert.equal(approved.phase, "issues");
	assert.equal(approve({ ...state, steps: noIssues.steps }, noIssues).phase, "running");
	assert.throws(() => approve(approved, cfg), /approval/);

	const out = run(approved, "issues", { epic: 10, stories: { a: 11, b: 12 } });
	assert.equal(out.state.phase, "running");
	assert.equal(out.state.epicIssue, 10);
	assert.equal(out.state.stories.a.issue, 11);
	assert.equal(out.state.stories.b.issue, 12);

	const partial = run(approved, "issues", { epic: 10, stories: { a: 11 } });
	assert.equal(partial.state.phase, "issues");
	assert.ok(notices(partial.effects).some((t) => t.includes("b")));
});

test("curate emits curator edits and finishes", () => {
	const edits = [{ role: "code-writer", content: "Run the tests first." }];
	const out = run({ ...atApproval(), phase: "curate" }, "curator", { edits });
	assert.equal(out.state.phase, "done");
	assert.deepEqual(out.effects, [{ type: "curator-edits", edits }]);
});

test("a stage that does not match the phase is refused naming the expected stage", () => {
	const state = run(startEpic("Add login", "epic", NOW, DEFAULT_STEPS), "spec", { summary: "spec written" }).state;
	const check = checkSpawn(state, cfg, "split", undefined, false);
	assert.ok(!check.ok && check.reason.includes("spec-review"), JSON.stringify(check));
	const busy = recordSpawn(state, "spec-review", undefined, "r1");
	assert.equal(checkSpawn(busy, cfg, "spec-review", undefined, false).ok, false);
});

test("functions do not mutate their input", () => {
	const state = atApproval();
	const snapshot = structuredClone(state);
	recordSpawn(state, "issues", undefined, "x");
	approve(state, cfg);
	const atSpec = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	const specSnapshot = structuredClone(atSpec);
	recordExit(atSpec, cfg, "spec", undefined, "r1", { stage: "spec", data: { summary: "s" } }, NOW);
	assert.deepEqual(state, snapshot);
	assert.deepEqual(atSpec, specSnapshot);
});
