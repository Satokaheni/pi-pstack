import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, startEpic, type EpicState } from "../extensions/pstack/epic.ts";
import { nextSteps, panelLeft, planPending, spawnProblem, stepsOfRole, type Board, type RoleRun } from "../extensions/pstack/next.ts";
import type { NormalizedReview } from "../extensions/pstack/review.ts";
import { DEFAULT_STEPS, type Steps } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { SMALL, withSteps } from "./workflow-helpers.ts";

const NOW = Date.UTC(2026, 11, 13, 9, 30);
const passed: NormalizedReview = { verdict: "pass", blockers: [], notes: [], downgraded: [] };

/** SMALL with a two-agent review panel in place of its one reviewer. */
const PANEL: Steps = { project: SMALL.project, story: SMALL.story.map((step) => (step.id === "review" ? { ...step, agent: ["rev-a", "rev-b"] } : step)) };
const config = withSteps(DEFAULT_WORKFLOW, PANEL);

function board(state: EpicState, roleRuns: [string, RoleRun][] = []): Board {
	return { state, config, auto: false, mergedPrs: new Set(), roleRuns: new Map(roleRuns) };
}

function atReview(): EpicState {
	const state = approve(startEpic("Add a flag", "small", NOW, PANEL), config);
	Object.assign(state.stories.s1, { stage: "review", started: true });
	return state;
}

test("stepsOfRole lists every step a role is an agent of", () => {
	assert.deepEqual(stepsOfRole(DEFAULT_STEPS, "code-writer"), ["code"]);
	assert.deepEqual(stepsOfRole(DEFAULT_STEPS, "interrogator-b"), ["interrogate"]);
	assert.deepEqual(stepsOfRole(DEFAULT_STEPS, "nobody"), []);
	const twice: Steps = { project: SMALL.project, story: [SMALL.story[0], { id: "plan-review", kind: "review", agent: "reviewer", onFail: "plan", sizes: ["small", "epic"] }, ...SMALL.story.slice(1)] };
	assert.deepEqual(stepsOfRole(twice, "reviewer"), ["plan-review", "review"]);
});

test("panelLeft lists the panel agents not yet reported", () => {
	const state = atReview();
	assert.deepEqual(panelLeft(board(state), "s1"), ["rev-a", "rev-b"]);
	state.stories.s1.interrogateResults = [{ role: "rev-a", review: passed }];
	assert.deepEqual(panelLeft(board(state), "s1"), ["rev-b"]);
	assert.deepEqual(panelLeft(board(state, [["r9", { role: "rev-b", stage: "review", story: "s1" }]]), "s1"), []);
	assert.match(nextSteps(board(state)), /story s1: spawn rev-b \(review\)/);
	assert.match(spawnProblem(board(state), "review", "s1", "rev-a") ?? "", /rev-a already reported on story s1 this round\. Spawn rev-b\./);
	assert.match(spawnProblem(board(state, [["r9", { role: "rev-b", stage: "review", story: "s1" }]]), "review", "s1", "rev-b") ?? "", /rev-b is already running on story s1 \(r9\)/);
	assert.equal(spawnProblem(board(state), "review", "s1", "rev-b"), undefined);
});

test("a one-agent step is no panel", () => {
	const state = atReview();
	state.stories.s1.stage = "code";
	assert.deepEqual(panelLeft(board(state), "s1"), []);
	assert.equal(spawnProblem(board(state), "code", "s1", "coder"), undefined);
	assert.match(nextSteps(board(state)), /story s1: spawn coder \(code\)/);
});

test("planPending holds while a small epic's plan or its review runs before approval", () => {
	const steps: Steps = { project: SMALL.project, story: [SMALL.story[0], { id: "plan-check", kind: "review", agent: "plan-reviewer", onFail: "plan", sizes: ["small", "epic"] }, ...SMALL.story.slice(1)] };
	const state = startEpic("Add a flag", "small", NOW, steps);
	assert.equal(planPending(state), true);
	state.stories.s1.stage = "plan-check";
	assert.equal(planPending(state), true);
	state.stories.s1.stage = "code";
	assert.equal(planPending(state), false);
	const epic = startEpic("Big", "epic", NOW, DEFAULT_STEPS);
	epic.stories = { s1: { ...state.stories.s1, stage: "impl" } };
	assert.equal(planPending(epic), false);
});

test("nextSteps names the epic's project step and its agents", () => {
	const state = startEpic("Big", "epic", NOW, DEFAULT_STEPS);
	assert.equal(nextSteps({ ...board(state), config: DEFAULT_WORKFLOW }), "Next: spawn spec-planner (spec).");
	const done = { ...state, phase: "curate" };
	assert.equal(nextSteps({ ...board(done), config: DEFAULT_WORKFLOW }), "Next: spawn curator (curator).");
});

test("the next-steps text names the cut-off role, story and /resume-agents", () => {
	const state = atReview();
	state.stories.s1.running = ["r7"];
	state.stories.s1.cutOff = ["r7"];
	const text = nextSteps(board(state));
	assert.match(text, /waiting on your choice for the cut-off rev-a, rev-b on s1: run \/resume-agents/);
	assert.doesNotMatch(text, /story s1: review running/);
});
