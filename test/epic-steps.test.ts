import assert from "node:assert/strict";
import { test } from "node:test";
import {
	approve,
	checkSpawn,
	recordExit,
	recordIssues,
	recordReview,
	recordCheck,
	recordPr,
	recordSpawn,
	recordTests,
	setRisky,
	startEpic,
	type Effect,
	type EpicState,
	type Step,
} from "../extensions/pstack/epic.ts";
import type { PlanResult } from "../extensions/pstack/results.ts";
import type { NormalizedReview } from "../extensions/pstack/review.ts";
import { storyCommand } from "../extensions/pstack/epic-stories.ts";
import { DEFAULT_STEPS, preApprovalSteps } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW, type WorkflowConfig } from "../extensions/pstack/workflow.ts";
import { SMALL, withoutStep, withSteps } from "./workflow-helpers.ts";

const NOW = Date.UTC(2026, 11, 13, 9, 30);
const small: WorkflowConfig = withSteps(DEFAULT_WORKFLOW, SMALL);
const cfg: WorkflowConfig = withoutStep(DEFAULT_WORKFLOW, "issues");

const passed: NormalizedReview = { verdict: "pass", blockers: [], notes: [], downgraded: [] };
const failed: NormalizedReview = {
	verdict: "fail",
	blockers: [{ title: "Off by one", severity: "blocker", proven: true, location: "src/a.ts:3", change: "use <" }],
	notes: [],
	downgraded: [],
};
const localPlan: PlanResult = { summary: "add the flag", proofMethod: "local", proofDetail: "npm start", ports: [] };
const brokenProof = { ok: false, method: "local", steps: [{ command: "npm start", output: "crash" }], behavior: "it crashes", artifacts: [] };

const notices = (effects: Effect[]): string[] => effects.flatMap((e) => (e.type === "notify" ? [e.text] : []));

let runs = 0;

function exit(state: EpicState, stage: string, story: string | undefined, data: unknown, config: WorkflowConfig): Step {
	assert.deepEqual(checkSpawn(state, config, stage, story, false), { ok: true }, `${stage} should be allowed`);
	const id = `r${++runs}`;
	return recordExit(recordSpawn(state, stage, story, id), config, stage, story, id, { stage, data }, NOW);
}

function review(state: EpicState, stage: string, story: string | undefined, normalized: NormalizedReview, config: WorkflowConfig): Step {
	assert.deepEqual(checkSpawn(state, config, stage, story, false), { ok: true }, `${stage} should be allowed`);
	const id = `r${++runs}`;
	return recordReview(recordSpawn(state, stage, story, id), config, stage, story, id, normalized, NOW);
}

/** An approved small epic on `steps`, with story s1 planned and placed at `stage`. */
function smallAt(stage: string, steps = SMALL, config = small): EpicState {
	const state = approve(startEpic("Add a flag", "small", NOW, steps), config);
	state.stories.s1.plan = localPlan;
	state.stories.s1.stage = stage;
	return state;
}

test("a small epic walks plan to pr", () => {
	let state = startEpic("Add a flag", "small", NOW, SMALL);
	assert.equal(state.phase, "awaiting-approval");
	assert.equal(state.approved, false);
	assert.equal(state.stories.s1.stage, "plan");
	assert.deepEqual(state.steps, SMALL);

	const plan = exit(state, "plan", "s1", localPlan, small);
	state = plan.state;
	assert.equal(state.stories.s1.stage, "code");
	assert.equal(state.phase, "awaiting-approval");
	assert.ok(notices(plan.effects).some((t) => t.includes("approval")), JSON.stringify(plan.effects));
	const gated = checkSpawn(state, small, "code", "s1", false);
	assert.ok(!gated.ok && gated.reason.includes("approval"), JSON.stringify(gated));

	state = approve(state, small);
	assert.equal(state.phase, "running");
	const code = exit(state, "code", "s1", {}, small);
	assert.deepEqual(code.effects, [{ type: "run-tests", story: "s1" }]);
	const tests = recordTests(code.state, small, "s1", true, "ok");
	assert.equal(tests.state.stories.s1.stage, "lint");
	assert.equal(tests.state.stories.s1.checkPending, true);
	assert.deepEqual(tests.effects, [{ type: "run-check", story: "s1", step: "lint" }]);
});

test("a review fail charges the target's counter", () => {
	const out = review(smallAt("review"), "review", "s1", failed, small);
	assert.equal(out.state.stories.s1.stage, "code");
	assert.equal(out.state.stories.s1.rounds.code, 1);
	assert.equal(out.state.stories.s1.rounds.review, undefined);
	assert.equal(out.state.stories.s1.fixFor, undefined);
	assert.ok(notices(out.effects).some((t) => t.includes("Round 1 of 3") && t.includes("coder (code)")), JSON.stringify(out.effects));
});

test("afterFix return skips straight back", () => {
	const out = exit(smallAt("proof"), "proof", "s1", brokenProof, small);
	assert.equal(out.state.stories.s1.stage, "code");
	assert.equal(out.state.stories.s1.fixFor, "proof");
	assert.equal(out.state.stories.s1.rounds.proof, 1);
	assert.equal(out.state.stories.s1.rounds.code, undefined);

	const code = exit(out.state, "code", "s1", {}, small);
	const tests = recordTests(code.state, small, "s1", true, "ok");
	assert.equal(tests.state.stories.s1.stage, "proof");
	assert.equal(tests.state.stories.s1.fixFor, undefined);
	assert.equal(tests.state.stories.s1.checkPending, undefined);
});

test("a risky-only step is skipped for a story that isn't risky", () => {
	const state = smallAt("thermo", DEFAULT_STEPS, cfg);
	assert.equal(review(state, "thermo", "s1", passed, cfg).state.stories.s1.stage, "pr");
	const risky = review(setRisky(state, "s1", true), "thermo", "s1", passed, cfg);
	assert.equal(risky.state.stories.s1.stage, "interrogate");
	assert.ok(!risky.effects.some((e) => e.type === "open-pr"));
});

test("a size-limited step is skipped", () => {
	let state = startEpic("Fix a typo", "tiny", NOW, DEFAULT_STEPS);
	assert.equal(state.stories.s1.stage, "code");
	state = exit(state, "code", "s1", {}, cfg).state;
	state = recordTests(state, cfg, "s1", true, "ok").state;
	assert.equal(state.stories.s1.stage, "code-review");
	const out = review(state, "code-review", "s1", passed, cfg);
	assert.equal(out.state.stories.s1.stage, "pr");
	assert.deepEqual(out.effects, [{ type: "open-pr", story: "s1", draft: false }]);
});

test("the epic keeps its own steps", () => {
	// workflow.json lost its lint step mid-epic: the epic still runs the list it started with.
	const edited = withoutStep(small, "lint");
	assert.equal(edited.steps.story.some((s) => s.id === "lint"), false);
	const code = exit(smallAt("code", SMALL, edited), "code", "s1", {}, edited);
	const tests = recordTests(code.state, edited, "s1", true, "ok");
	assert.equal(tests.state.stories.s1.stage, "lint");
	assert.deepEqual(tests.effects, [{ type: "run-check", story: "s1", step: "lint" }]);
});

test("send-back to a step that doesn't run", () => {
	const out = exit(startEpic("Fix a typo", "tiny", NOW, DEFAULT_STEPS), "code", "s1", { testWrong: "x" }, cfg);
	const said = notices(out.effects);
	assert.equal(said.length, 1);
	assert.ok(said[0].includes("doesn't run for a tiny epic"), said[0]);
	assert.ok(out.effects.some((e) => e.type === "run-tests"));
	assert.equal(out.state.stories.s1.stage, "code");
	assert.equal(out.state.stories.s1.testsPending, true);
	assert.equal(out.state.stories.s1.rounds["tests-review"], undefined);
	assert.equal(out.state.stories.s1.rounds.tests, undefined);
});

test("split refuses a story id that is a project step id", () => {
	let state = startEpic("Add login", "epic", NOW, DEFAULT_STEPS);
	state = exit(state, "spec", undefined, { summary: "spec written" }, cfg).state;
	state = review(state, "spec-review", undefined, passed, cfg).state;
	assert.equal(state.phase, "split");
	const out = exit(state, "split", undefined, { stories: [{ id: "spec-review", title: "X", acceptance: [], dependsOn: [] }] }, cfg);
	assert.equal(out.state.phase, "split");
	assert.deepEqual(out.state.stories, {});
	assert.ok(notices(out.effects).some((t) => t.includes("spec-review")), JSON.stringify(out.effects));
});

test("only a small epic's plan and its reviews run before approval", () => {
	assert.deepEqual(preApprovalSteps(DEFAULT_STEPS, "small"), ["impl", "impl-review"]);
	assert.deepEqual(preApprovalSteps(SMALL, "small"), ["plan"]);
	assert.deepEqual(preApprovalSteps(DEFAULT_STEPS, "epic"), []);
	assert.deepEqual(preApprovalSteps(DEFAULT_STEPS, "tiny"), []);
});

// ---- check steps ----

/** A small epic with story s1 entered into its lint check. */
function atLint(): EpicState {
	const code = exit(smallAt("code"), "code", "s1", {}, small);
	return recordTests(code.state, small, "s1", true, "ok").state;
}

test("a failing check sends the work back and counts a round", () => {
	const out = recordCheck(atLint(), small, "s1", false, "lint error");
	const s = out.state.stories.s1;
	assert.equal(s.stage, "code");
	assert.equal(s.rounds.code, 1);
	assert.equal(s.checkPending, undefined);
	assert.ok(notices(out.effects).some((t) => t.includes("The lint check failed (story s1). Output: lint error")), JSON.stringify(out.effects));
	const again = recordTests(exit(out.state, "code", "s1", {}, small).state, small, "s1", true, "ok");
	assert.equal(again.state.stories.s1.stage, "lint");
	assert.equal(again.state.stories.s1.checkPending, true);
});

test("a passing check moves on", () => {
	const out = recordCheck(atLint(), small, "s1", true, "clean");
	assert.equal(out.state.stories.s1.stage, "review");
	assert.equal(out.state.stories.s1.checkPending, undefined);
});

test("check output is cut to its last 600 characters", () => {
	const output = `FIRSTLINE${"x".repeat(4000)}${"y".repeat(991)}`;
	const text = notices(recordCheck(atLint(), small, "s1", false, output).effects).join("\n");
	assert.ok(text.includes(output.slice(-600)));
	assert.ok(!text.includes(output.slice(-601)));
	assert.ok(!text.includes("FIRSTLINE"));
});

test("a refused check command makes the story stuck without a round", () => {
	const out = recordCheck(atLint(), small, "s1", false, "", "git push is refused");
	const s = out.state.stories.s1;
	assert.equal(s.stage, "stuck");
	assert.equal(s.rounds.code, undefined);
	assert.deepEqual(s.stuckAt, { loop: "code", stage: "lint", tests: true });
	assert.equal(s.stuckReason, "git push is refused: fix the lint command in workflow.json, then /story s1 retry");
});

test("retry on a story stuck on a refused check runs the check again", () => {
	const stuck = recordCheck(atLint(), small, "s1", false, "", "git push is refused").state;
	const out = storyCommand(stuck, small, "s1", "retry");
	assert.equal(out.state.stories.s1.stage, "lint");
	assert.equal(out.state.stories.s1.checkPending, true);
	assert.ok(out.effects.some((e) => e.type === "run-check" && e.story === "s1" && e.step === "lint"));
});

test("a check result with no check pending is ignored", () => {
	const idle = smallAt("lint");
	const out = recordCheck(idle, small, "s1", false, "boom");
	assert.equal(out.state.stories.s1.stage, "lint");
	assert.equal(out.state.stories.s1.rounds.code, undefined);
	assert.ok(notices(out.effects).some((t) => t.includes("no check was pending")));
});

test("dropping a story clears its pending check", () => {
	const out = storyCommand(atLint(), small, "s1", "drop");
	assert.equal(out.state.stories.s1.stage, "dropped");
	assert.equal(out.state.stories.s1.checkPending, undefined);
});

// ---- a pr step with its own id ----

const RENAMED_PR = { project: SMALL.project, story: SMALL.story.map((step) => (step.kind === "pr" ? { ...step, id: "open-pr" } : step)) };

test("a pr step named other than pr takes its PR and finishes the story", () => {
	const config = withSteps(DEFAULT_WORKFLOW, RENAMED_PR);
	const proof = { ok: true, method: "local", steps: [{ command: "npm start", output: "up" }], behavior: "it runs", artifacts: [] };
	const out = exit(smallAt("proof", RENAMED_PR, config), "proof", "s1", proof, config);
	assert.equal(out.state.stories.s1.stage, "open-pr");
	assert.deepEqual(out.effects, [{ type: "open-pr", story: "s1", draft: false }]);
	const draft = recordPr(out.state, config, "s1", "https://github.com/o/r/pull/3", true);
	assert.equal(draft.state.stories.s1.prUrl, "https://github.com/o/r/pull/3");
	assert.equal(draft.state.stories.s1.stage, "open-pr");
	const done = recordPr(out.state, config, "s1", "https://github.com/o/r/pull/3", false);
	assert.equal(done.state.stories.s1.stage, "done");
});

test("send-back to a risky-only review: a story that isn't risky runs its tests as they are", () => {
	const steps = { ...DEFAULT_STEPS, story: DEFAULT_STEPS.story.map((step) => (step.id === "tests-review" ? { ...step, when: "risky" as const } : step)) };
	const config = withSteps(cfg, steps);
	const out = exit(smallAt("code", steps, config), "code", "s1", { testWrong: "the fixture is stale" }, config);
	assert.equal(out.state.stories.s1.stage, "code");
	assert.equal(out.state.stories.s1.testsPending, true);
	assert.equal(out.state.stories.s1.testWrongUsed, undefined);
	assert.ok(notices(out.effects).some((t) => t.includes("tests-review doesn't run") && t.includes("risky")), JSON.stringify(out.effects));
	const risky = exit(setRisky(smallAt("code", steps, config), "s1", true), "code", "s1", { testWrong: "the fixture is stale" }, config);
	assert.equal(risky.state.stories.s1.stage, "tests");
	assert.equal(risky.state.stories.s1.testWrongUsed, true);
});

// ---- the issues step: the issue writer drafts, the extension creates ----

const TICKETS = { project: [...SMALL.project, { id: "tickets", kind: "issues" as const, agent: "issue-writer", sizes: ["small" as const, "epic" as const] }], story: SMALL.story };
const tickets = withSteps(DEFAULT_WORKFLOW, TICKETS);
const drafts = { epic: { title: "Add a flag", body: "Adds the flag." }, stories: { s1: { title: "The flag", body: "- [ ] the flag works" } } };

/** An approved small epic whose issues step, named tickets, is next. */
function atTickets(): EpicState {
	const state = approve(startEpic("Add a flag", "small", NOW, TICKETS), tickets);
	assert.equal(state.phase, "tickets");
	return state;
}

test("an issues result asks the extension to create the issues", () => {
	const out = exit(atTickets(), "tickets", undefined, drafts, tickets);
	assert.deepEqual(out.effects, [{ type: "create-issues", epic: drafts.epic, stories: drafts.stories }]);
	assert.equal(out.state.epicIssue, undefined);
	assert.equal(out.state.stories.s1.issue, undefined);
	assert.equal(out.state.phase, "tickets");
});

test("an issues result missing a story asks for nothing and stays put", () => {
	const out = exit(atTickets(), "tickets", undefined, { epic: drafts.epic, stories: {} }, tickets);
	assert.ok(!out.effects.some((e) => e.type === "create-issues"), JSON.stringify(out.effects));
	assert.ok(notices(out.effects).some((t) => t.includes("s1")), JSON.stringify(out.effects));
	assert.equal(out.state.phase, "tickets");
});

test("recordIssues stores the numbers and moves past the issues step", () => {
	const out = recordIssues(atTickets(), tickets, 10, { s1: 11 });
	assert.equal(out.state.epicIssue, 10);
	assert.equal(out.state.stories.s1.issue, 11);
	assert.equal(out.state.phase, "running");
	assert.throws(() => recordIssues(out.state, tickets, 10, { s1: 11 }), /tickets/, "the epic is past its issues step");
});
