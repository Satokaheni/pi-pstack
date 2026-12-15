import assert from "node:assert/strict";
import { test } from "node:test";
import {
	approve,
	checkSpawn,
	readyStories,
	recordExit,
	recordPr,
	recordReview,
	recordSpawn,
	recordTests,
	recordUncommitted,
	replan,
	setRisky,
	startEpic,
	storyCommand,
	waitingOnMerge,
	type Effect,
	type EpicState,
	type Step,
} from "../extensions/pstack/epic.ts";
import { nextSteps, waitingOnUser } from "../extensions/pstack/next.ts";
import type { PlanResult } from "../extensions/pstack/results.ts";
import type { NormalizedReview } from "../extensions/pstack/review.ts";
import { agentsOf, findStep, roundsOf } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW, type WorkflowConfig } from "../extensions/pstack/workflow.ts";
import { withoutStep } from "./workflow-helpers.ts";

const NOW = Date.UTC(2026, 11, 12, 9, 30);
const cfg: WorkflowConfig = withoutStep(DEFAULT_WORKFLOW, "issues");

const passed: NormalizedReview = { verdict: "pass", blockers: [], notes: [], downgraded: [] };
const failed = (title: string): NormalizedReview => ({
	verdict: "fail",
	blockers: [{ title, severity: "blocker", proven: true, command: "npm test", excerpt: "1 failing" }],
	notes: [],
	downgraded: [],
});

const localPlan: PlanResult = { summary: "add the endpoint", proofMethod: "local", proofDetail: "npm start", ports: [] };
const proofOk = {
	ok: true,
	method: "local",
	steps: [{ command: "npm start", output: "listening on 3000" }],
	behavior: "login returns a token",
	artifacts: [],
};

const notices = (effects: Effect[]): string[] => effects.flatMap((e) => (e.type === "notify" ? [e.text] : []));
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

let runs = 0;

function exit(state: EpicState, stage: string, story: string | undefined, data: unknown, config = cfg): Step {
	assert.deepEqual(checkSpawn(state, config, stage, story, false), { ok: true }, `${stage} ${story ?? ""} should be allowed`);
	const id = `r${++runs}`;
	return recordExit(recordSpawn(state, stage, story, id), config, stage, story, id, { stage, data }, NOW);
}

function review(state: EpicState, stage: string, story: string | undefined, normalized: NormalizedReview, config = cfg): Step {
	assert.deepEqual(checkSpawn(state, config, stage, story, false), { ok: true }, `${stage} ${story ?? ""} should be allowed`);
	const id = `r${++runs}`;
	return recordReview(recordSpawn(state, stage, story, id), config, stage, story, id, normalized, NOW);
}

/** A running epic (approved, no issue tracking) with the given stories. */
function running(stories: { id: string; dependsOn?: string[] }[], config = cfg): EpicState {
	let state = startEpic("Add login", "epic", NOW, config.steps);
	state = exit(state, "spec", undefined, { summary: "spec written" }, config).state;
	state = review(state, "spec-review", undefined, passed, config).state;
	const specs = stories.map((s) => ({ id: s.id, title: `Story ${s.id}`, acceptance: ["works"], dependsOn: s.dependsOn ?? [] }));
	state = exit(state, "split", undefined, { stories: specs }, config).state;
	return approve(state, config);
}

/** Feeds the story's current stage a passing result (and a passing test run after code and deslop). */
function pass(state: EpicState, id: string, plan: PlanResult = localPlan, config = cfg): Step {
	const stage = state.stories[id].stage;
	const data: Record<string, unknown> = {
		impl: plan,
		tests: { command: "npm test" },
		code: {},
		proof: proofOk,
		deslop: { summary: "removed slop" },
	};
	if (stage === "interrogate") {
		const effects: Effect[] = [];
		for (const role of agentsOf(findStep(config.steps, stage)!)) {
			const runId = `r${++runs}`;
			const out = recordReview(recordSpawn(state, stage, id, runId), config, stage, id, runId, passed, NOW, role);
			state = out.state;
			effects.push(...out.effects);
		}
		return { state, effects };
	}
	if (!(stage in data)) return review(state, stage, id, passed, config);
	const out = exit(state, stage, id, data[stage], config);
	if (stage !== "code" && stage !== "deslop") return out;
	assert.ok(types(out.effects).includes("run-tests"), `${stage} should run the tests`);
	const tests = recordTests(out.state, config, id, true, "ok");
	return { state: tests.state, effects: [...out.effects, ...tests.effects] };
}

/** Passes stages until the story reaches `stage`, returning the stages it went through. */
function passUntil(state: EpicState, id: string, stage: string, plan = localPlan, config = cfg) {
	const seen: string[] = [];
	const effects: Effect[][] = [];
	while (state.stories[id].stage !== stage) {
		assert.ok(seen.length < 20, `story ${id} never reached ${stage}: ${seen.join(" > ")}`);
		seen.push(state.stories[id].stage);
		const out = pass(state, id, plan, config);
		state = out.state;
		effects.push(out.effects);
	}
	return { state, seen, effects };
}

/** Runs the story to an open PR. */
function finish(state: EpicState, id: string, url: string, plan = localPlan): EpicState {
	return recordPr(passUntil(state, id, "pr", plan).state, cfg, id, url, false).state;
}

test("happy path reaches pr", () => {
	const { state, seen, effects } = passUntil(running([{ id: "a" }]), "a", "pr");
	assert.deepEqual(seen, ["impl", "impl-review", "tests", "tests-review", "code", "code-review", "proof", "deslop", "thermo"]);
	const withTests = seen.filter((_, i) => types(effects[i]).includes("run-tests"));
	assert.deepEqual(withTests, ["code", "deslop"]);
	assert.deepEqual(effects.at(-1)?.filter((e) => e.type === "open-pr"), [{ type: "open-pr", story: "a", draft: false }]);
	assert.equal(state.stories.a.testCommand, "npm test");
	assert.deepEqual(state.stories.a.plan, localPlan);

	const done = recordPr(state, cfg, "a", "https://github.com/o/r/pull/7", false);
	assert.equal(done.state.stories.a.stage, "done");
	assert.equal(done.state.stories.a.prUrl, "https://github.com/o/r/pull/7");
	assert.equal(done.state.phase, "curate");
	assert.ok(notices(done.effects).some((t) => t.includes("curator")), JSON.stringify(done.effects));
	const noCurator = withoutStep(cfg, "curator");
	const ended = recordPr({ ...state, steps: noCurator.steps }, noCurator, "a", "u", false);
	assert.equal(ended.state.phase, "done");
	assert.ok(notices(ended.effects).some((t) => t.includes("epic is done")), JSON.stringify(ended.effects));
});

test("none skips proof", () => {
	const plan: PlanResult = { ...localPlan, proofMethod: "none", proofDetail: "Slack only runs in production" };
	const { seen } = passUntil(running([{ id: "a" }]), "a", "pr", plan);
	assert.deepEqual(seen, ["impl", "impl-review", "tests", "tests-review", "code", "code-review", "deslop", "thermo"]);
});

test("thermo fail returns via code then tests to thermo", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "thermo").state;
	const fail: NormalizedReview = {
		verdict: "fail",
		blockers: [{ title: "God function", severity: "blocker", proven: true, location: "src/login.ts:10-80", change: "split it" }],
		notes: [],
		downgraded: [],
	};
	const out = review(state, "thermo", "a", fail);
	state = out.state;
	assert.equal(state.stories.a.stage, "code");
	assert.equal(state.stories.a.fixFor, "thermo");
	assert.equal(state.stories.a.rounds.thermo, 1);
	assert.equal(state.stories.a.rounds.code, undefined);
	const lessons = out.effects.flatMap((e) => (e.type === "lessons" ? e.entries : []));
	assert.deepEqual(lessons, [
		{
			date: "2026-12-12",
			epic: "Add login",
			story: "a",
			author: "code-writer",
			reviewer: "thermonuclear-reviewer",
			title: "God function",
			evidence: "src/login.ts:10-80: split it",
		},
	]);

	const code = exit(state, "code", "a", {});
	assert.deepEqual(code.effects, [{ type: "run-tests", story: "a" }]);
	assert.equal(code.state.stories.a.stage, "code");
	const busy = checkSpawn(code.state, cfg, "code", "a", false);
	assert.ok(!busy.ok && busy.reason.includes("test run"), JSON.stringify(busy));
	const tested = recordTests(code.state, cfg, "a", true, "ok");
	assert.equal(tested.state.stories.a.stage, "thermo");
	assert.equal(tested.state.stories.a.fixFor, undefined);
	assert.deepEqual(tested.state.stories.a.running, []);
});

test("risky story waits for both interrogators", () => {
	let state = setRisky(running([{ id: "a" }]), "a", true);
	assert.equal(state.stories.a.risky, true);
	state = passUntil(state, "a", "interrogate").state;

	assert.deepEqual(checkSpawn(state, cfg, "interrogate", "a", false), { ok: true });
	state = recordSpawn(state, "interrogate", "a", "ia");
	assert.deepEqual(checkSpawn(state, cfg, "interrogate", "a", false), { ok: true });
	state = recordSpawn(state, "interrogate", "a", "ib");
	assert.equal(checkSpawn(state, cfg, "interrogate", "a", false).ok, false);

	const first = recordReview(state, cfg, "interrogate", "a", "ia", passed, NOW, "interrogator-a");
	assert.equal(first.state.stories.a.stage, "interrogate");
	assert.ok(!types(first.effects).includes("open-pr"));
	assert.ok(notices(first.effects).some((t) => t.includes("interrogator-b")));

	const second = recordReview(first.state, cfg, "interrogate", "a", "ib", failed("Token never expires"), NOW, "interrogator-b");
	assert.equal(second.state.stories.a.stage, "code");
	assert.equal(second.state.stories.a.fixFor, "interrogate");
	assert.equal(second.state.stories.a.rounds.interrogate, 1);
	const lessons = second.effects.flatMap((e) => (e.type === "lessons" ? e.entries : []));
	assert.deepEqual(lessons.map((l) => [l.reviewer, l.author, l.title]), [["interrogator-b", "code-writer", "Token never expires"]]);

	// After the fix and a passing test run, both interrogators run again and two passes open the PR.
	state = pass(second.state, "a").state;
	assert.equal(state.stories.a.stage, "interrogate");
	assert.deepEqual(state.stories.a.interrogateResults, []);
	const out = pass(state, "a");
	assert.equal(out.state.stories.a.stage, "pr");
	assert.deepEqual(out.effects.filter((e) => e.type === "open-pr"), [{ type: "open-pr", story: "a", draft: false }]);

	// Without the interrogate step, a risky story skips the stage.
	const off = withoutStep(cfg, "interrogate");
	const skipped = passUntil(setRisky(running([{ id: "a" }], off), "a", true), "a", "pr", localPlan, off);
	assert.ok(!skipped.seen.includes("interrogate"));
});

test("test-wrong back-edge only once", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "code").state;
	const back = exit(state, "code", "a", { testWrong: "the test expects 200 for a bad password" });
	state = back.state;
	assert.equal(state.stories.a.stage, "tests");
	assert.equal(state.stories.a.rounds.tests, 1);
	assert.ok(!types(back.effects).includes("run-tests"));
	assert.ok(notices(back.effects).some((t) => t.includes("test-writer")));

	state = passUntil(state, "a", "code").state;
	// The second time, the tests run as they are, so a fail counts a code round and the loop limit applies.
	const again = exit(state, "code", "a", { testWrong: "still wrong" });
	assert.equal(again.state.stories.a.stage, "code");
	assert.equal(again.state.stories.a.rounds.tests, 1);
	assert.deepEqual(types(again.effects), ["notify", "run-tests"]);
	assert.equal(again.state.stories.a.testsPending, true);
	const failedRun = recordTests(again.state, cfg, "a", false, "1 failing");
	assert.equal(failedRun.state.stories.a.rounds.code, 1);
	assert.equal(failedRun.state.stories.a.testsPending, undefined);
});

test("limit makes stuck with draft PR", () => {
	let state = passUntil(running([{ id: "a" }, { id: "b", dependsOn: ["a"] }]), "a", "code-review").state;
	const effects: Effect[] = [];
	for (let i = 1; i <= 3; i++) {
		const out = review(state, "code-review", "a", failed(`Bug ${i}`));
		state = out.state;
		effects.push(...out.effects);
		if (i < 3) state = passUntil(state, "a", "code-review").state;
	}
	const a = state.stories.a;
	assert.equal(a.stage, "stuck");
	assert.equal(a.rounds.code, 3);
	assert.ok(a.stuckReason?.includes("code"), a.stuckReason);
	assert.deepEqual(effects.filter((e) => e.type === "open-pr"), [{ type: "open-pr", story: "a", draft: true }]);
	assert.ok(notices(effects).some((t) => t.includes("stuck") && t.includes("/story a retry")));

	const refused = checkSpawn(state, cfg, "code", "a", true);
	assert.ok(!refused.ok && refused.reason.includes("/story a retry"), JSON.stringify(refused));
	assert.equal(checkSpawn(state, cfg, "impl", "b", false).ok, false);

	const withDraft = recordPr(state, cfg, "a", "https://github.com/o/r/pull/9", true).state;
	assert.equal(withDraft.stories.a.stage, "stuck");
	assert.equal(withDraft.stories.a.draft, true);
	// A draft PR for a story that is neither stuck nor at pr is ignored.
	const ignored = recordPr(state, cfg, "b", "https://github.com/o/r/pull/10", true);
	assert.deepEqual(ignored, { state, effects: [] });

	// The limit holds in checkSpawn too, auto mode included.
	const atLimit = passUntil(running([{ id: "c" }]), "c", "code-review").state;
	atLimit.stories.c.rounds.code = 3;
	const limited = checkSpawn(atLimit, cfg, "code-review", "c", true);
	assert.ok(!limited.ok && limited.reason.includes("limit"), JSON.stringify(limited));
});

test("failed test runs count code rounds", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "code").state;
	state = exit(state, "code", "a", {}).state;
	const out = recordTests(state, cfg, "a", false, "AssertionError: expected 200, got 500");
	assert.equal(out.state.stories.a.stage, "code");
	assert.equal(out.state.stories.a.rounds.code, 1);
	assert.ok(notices(out.effects).some((t) => t.includes("expected 200, got 500") && t.includes("code-writer")));

	// A failing run after deslop also goes back to the Code Writer.
	state = passUntil(out.state, "a", "deslop").state;
	state = exit(state, "deslop", "a", { summary: "removed slop" }).state;
	const afterDeslop = recordTests(state, cfg, "a", false, "1 failing");
	assert.equal(afterDeslop.state.stories.a.stage, "code");
	assert.equal(afterDeslop.state.stories.a.rounds.code, 2);
});

test("no test command blocks without a round", () => {
	let state = startEpic("Fix typo in README", "tiny", NOW, cfg.steps);
	state = exit(state, "code", "s1", {}).state;
	assert.equal(state.stories.s1.testsPending, true);
	const out = recordTests(state, cfg, "s1", false, "no test command");
	assert.equal(out.state.stories.s1.stage, "stuck");
	assert.equal(out.state.stories.s1.stuckReason, "no test command: set testCommand in workflow.json, then /story s1 retry");
	assert.equal(out.state.stories.s1.rounds.code, undefined);
	assert.deepEqual(types(out.effects), ["notify"]);
	assert.ok(notices(out.effects).some((t) => t.includes("no test command")));
	assert.equal(checkSpawn(out.state, cfg, "code", "s1", true).ok, false);

	// Retry runs the tests again; it does not respawn the Code Writer.
	const retried = storyCommand(out.state, { ...cfg, testCommand: "npm test" }, "s1", "retry");
	assert.equal(retried.state.stories.s1.stage, "code");
	assert.equal(retried.state.stories.s1.testsPending, true);
	assert.ok(types(retried.effects).includes("run-tests"));
	assert.equal(retried.state.stories.s1.extraRounds.code, undefined);
	assert.equal(recordTests(retried.state, cfg, "s1", true, "ok").state.stories.s1.stage, "code-review");

	// A tiny story goes code, code-review, then the PR: no planners, proof, deslop or thermo.
	const tiny = passUntil(setRisky(startEpic("Fix typo", "tiny", NOW, cfg.steps), "s1", true), "s1", "pr");
	assert.deepEqual(tiny.seen, ["code", "code-review"]);
});

test("invalid plan stays at impl", () => {
	const state = running([{ id: "a" }]);
	const out = exit(state, "impl", "a", { ...localPlan, proofMethod: "none", proofDetail: "" });
	assert.equal(out.state.stories.a.stage, "impl");
	assert.equal(out.state.stories.a.rounds.impl, 1);
	assert.ok(notices(out.effects).some((t) => t.includes("proofMethod none needs a reason")));
	assert.deepEqual(checkSpawn(out.state, cfg, "impl", "a", false), { ok: true });
});

test("one dependency waits for done, several wait for merge", () => {
	let state = running([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c" }, { id: "d", dependsOn: ["a", "c"] }]);
	const none = new Set<string>();
	assert.deepEqual(readyStories(state, cfg, none, new Set(), false), ["a", "c"]);
	const early = checkSpawn(state, cfg, "impl", "b", false);
	assert.ok(!early.ok && early.reason.includes("a"), JSON.stringify(early));

	state = finish(state, "a", "https://github.com/o/r/pull/1");
	// Order follows the waves: a, c, then b, d.
	assert.deepEqual(readyStories(state, cfg, none, new Set(), false), ["c", "b"]);
	state = finish(state, "c", "https://github.com/o/r/pull/3");
	assert.deepEqual(readyStories(state, cfg, none, new Set(), false), ["b"]);
	assert.deepEqual(waitingOnMerge(state, new Set(["https://github.com/o/r/pull/1"])), { d: ["https://github.com/o/r/pull/3"] });
	assert.deepEqual(readyStories(state, cfg, new Set(["https://github.com/o/r/pull/1"]), new Set(), false), ["b"]);
	const merged = new Set(["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/3"]);
	assert.deepEqual(readyStories(state, cfg, merged, new Set(), false), ["b", "d"]);
	assert.deepEqual(waitingOnMerge(state, merged), {});
});

test("at most maxParallelStories stories run at once", () => {
	const config = { ...cfg, maxParallelStories: 2 };
	let state = running([{ id: "a" }, { id: "b" }, { id: "c" }], config);
	assert.deepEqual(readyStories(state, config, new Set(), new Set(), false), ["a", "b"]);
	state = exit(state, "impl", "a", localPlan, config).state;
	state = exit(state, "impl", "b", localPlan, config).state;
	assert.deepEqual(readyStories(state, config, new Set(), new Set(), false), ["a", "b"]);
	const full = checkSpawn(state, config, "impl", "c", false);
	assert.ok(!full.ok && full.reason.includes("2"), JSON.stringify(full));
});

test("ports block parallel proof", () => {
	const plan = { ...localPlan, ports: [3000] };
	let state = running([{ id: "a" }, { id: "b" }]);
	state = passUntil(state, "a", "proof", plan).state;
	state = passUntil(state, "b", "proof", plan).state;
	// Both wait at proof on port 3000: only the first is listed, since listing reserves its ports.
	assert.deepEqual(readyStories(state, cfg, new Set(), new Set(), false), ["a"]);
	assert.deepEqual(readyStories(state, cfg, new Set(), new Set([3000]), false), []);

	state = recordSpawn(state, "proof", "a", "pa");
	assert.deepEqual(readyStories(state, cfg, new Set(), new Set(), false), []);
	const blocked = checkSpawn(state, cfg, "proof", "b", false);
	assert.ok(!blocked.ok && blocked.reason.includes("3000"), JSON.stringify(blocked));

	const failedProof = recordExit(state, cfg, "proof", "a", "pa", { stage: "proof", data: { ...proofOk, ok: false, behavior: "login returns 500" } }, NOW);
	assert.equal(failedProof.state.stories.a.stage, "code");
	assert.equal(failedProof.state.stories.a.fixFor, "proof");
	assert.equal(failedProof.state.stories.a.rounds.proof, 1);
	assert.deepEqual(checkSpawn(failedProof.state, cfg, "proof", "b", false), { ok: true });
});

test("retry grants a round; drop blocks dependents", () => {
	let state = passUntil(running([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }, { id: "d" }]), "a", "code-review").state;
	for (let i = 1; i <= 3; i++) {
		state = review(state, "code-review", "a", failed(`Bug ${i}`)).state;
		if (i < 3) state = passUntil(state, "a", "code-review").state;
	}
	assert.equal(state.stories.a.stage, "stuck");
	assert.throws(() => storyCommand(state, cfg, "b", "retry"), /not stuck/);

	const retried = storyCommand(state, cfg, "a", "retry");
	assert.equal(retried.state.stories.a.stage, "code");
	assert.equal(retried.state.stories.a.extraRounds.code, 1);
	assert.equal(retried.state.stories.a.stuckReason, undefined);
	assert.ok(notices(retried.effects).some((t) => t.includes("code-writer")));
	state = passUntil(retried.state, "a", "code-review").state;
	state = review(state, "code-review", "a", failed("Bug 4")).state;
	assert.equal(state.stories.a.stage, "stuck");
	assert.equal(state.stories.a.rounds.code, 4);
	assert.equal(storyCommand(state, cfg, "a", "retry", 2).state.stories.a.extraRounds.code, 3);

	const passedOver = storyCommand(state, cfg, "a", "pass");
	assert.equal(passedOver.state.stories.a.stage, "proof");
	assert.equal(passedOver.state.stories.a.rounds.code, 0);
	// Later stages that count the code loop (code-review after a test fail, deslop) are not refused as at the limit.
	const onward = passUntil(passedOver.state, "a", "pr");
	assert.deepEqual(onward.seen, ["proof", "deslop", "thermo"]);

	const dropped = storyCommand(state, cfg, "a", "drop");
	assert.equal(dropped.state.stories.a.stage, "dropped");
	assert.equal(dropped.state.stories.b.stage, "blocked");
	assert.equal(dropped.state.stories.c.stage, "blocked");
	assert.equal(dropped.state.phase, "running");
	const refused = checkSpawn(dropped.state, cfg, "impl", "b", false);
	assert.ok(!refused.ok && refused.reason.includes("blocked"), JSON.stringify(refused));
	// Once every story is done, dropped or blocked, the epic moves to the curator.
	assert.equal(storyCommand(dropped.state, cfg, "d", "drop").state.phase, "curate");
});

test("dropping a story that waits on a cut-off role stops waiting on the user's choice", () => {
	const state = running([{ id: "a" }, { id: "b" }]);
	Object.assign(state.stories.a, { running: ["a3", "a4"], cutOff: ["a3"] });
	assert.match(waitingOnUser(state, false) ?? "", /waiting on your choice for the cut-off/);
	const dropped = storyCommand(state, cfg, "a", "drop").state;
	assert.equal(dropped.stories.a.cutOff, undefined);
	assert.deepEqual(dropped.stories.a.running, ["a4"], "a run still working is stopped by the drop, which then records its exit");
	assert.equal(waitingOnUser(dropped, false), undefined);
	assert.doesNotMatch(nextSteps({ state: dropped, config: cfg, auto: false, mergedPrs: new Set(), roleRuns: new Map() }), /waiting on your choice/);
});

test("a stuck proof retries through the code writer back to proof", () => {
	const plan = { ...localPlan, ports: [3000] };
	let state = passUntil(running([{ id: "a" }]), "a", "proof", plan).state;
	const broken = { ...proofOk, ok: false, behavior: "the stack does not start" };
	for (let i = 1; i <= 3; i++) {
		state = exit(state, "proof", "a", broken).state;
		if (i < 3) state = passUntil(state, "a", "proof", plan).state;
	}
	assert.equal(state.stories.a.stage, "stuck");
	const retried = storyCommand(state, cfg, "a", "retry").state;
	assert.equal(retried.stories.a.stage, "code");
	assert.equal(retried.stories.a.fixFor, "proof");
	assert.equal(passUntil(retried, "a", "proof", plan).seen.join(","), "code");
	const over = storyCommand(state, cfg, "a", "pass").state;
	assert.equal(over.stories.a.stage, "deslop");
	assert.equal(over.stories.a.fixFor, undefined);
});

test("spec loop: retry sends the planner back, pass goes to split, drop is refused", () => {
	let state = startEpic("Add login", "epic", NOW, cfg.steps);
	assert.throws(() => storyCommand(state, cfg, "spec", "retry"), /not stuck/);
	for (let i = 1; i <= 3; i++) {
		state = exit(state, "spec", undefined, { summary: `draft ${i}` }).state;
		const out = review(state, "spec-review", undefined, failed(`Gap ${i}`));
		state = out.state;
		if (i === 3) assert.ok(notices(out.effects).some((t) => t.includes("/story spec retry")));
	}
	assert.equal(state.phase, "spec-review");
	const retried = storyCommand(state, cfg, "spec", "retry", 2);
	assert.equal(retried.state.phase, "spec");
	assert.equal(retried.state.extraRounds.spec, 2);
	assert.deepEqual(checkSpawn(retried.state, cfg, "spec", undefined, false), { ok: true });
	assert.equal(storyCommand(state, cfg, "spec", "pass").state.phase, "split");
	assert.throws(() => storyCommand(state, cfg, "spec", "drop"), /spec/);
});

test("small epic plans before approval; the gate holds from tests on", () => {
	let state = startEpic("Add a flag", "small", NOW, cfg.steps);
	state = exit(state, "impl", "s1", localPlan).state;
	assert.equal(state.phase, "awaiting-approval");
	const out = review(state, "impl-review", "s1", passed);
	state = out.state;
	assert.equal(state.phase, "awaiting-approval");
	assert.equal(state.stories.s1.stage, "tests");
	assert.ok(notices(out.effects).some((t) => t.includes("approval")));
	const gated = checkSpawn(state, cfg, "tests", "s1", false);
	assert.ok(!gated.ok && gated.reason.includes("approval"), JSON.stringify(gated));
	assert.deepEqual(checkSpawn(state, cfg, "tests", "s1", true), { ok: true });
	assert.deepEqual(checkSpawn(approve(state, cfg), cfg, "tests", "s1", false), { ok: true });
});

test("refusals name the role and the next step", () => {
	const state = passUntil(running([{ id: "a" }, { id: "b" }]), "a", "code").state;
	const wrong = checkSpawn(state, cfg, "thermo", "a", false);
	assert.ok(!wrong.ok && wrong.reason.includes("thermonuclear-reviewer") && wrong.reason.includes("code-writer"), JSON.stringify(wrong));

	const atPr = passUntil(state, "a", "pr").state;
	const pr = checkSpawn(atPr, cfg, "code", "a", false);
	assert.ok(!pr.ok && pr.reason.includes("PR"), JSON.stringify(pr));
	const done = checkSpawn(recordPr(atPr, cfg, "a", "u", false).state, cfg, "code", "a", false);
	assert.ok(!done.ok && done.reason.includes("done"), JSON.stringify(done));

	const auto = startEpic("Add login", "epic", NOW, cfg.steps);
	const early = checkSpawn(auto, cfg, "split", undefined, true);
	assert.ok(!early.ok && early.reason.includes("spec-planner"), JSON.stringify(early));
});

test("unknown run ids are ignored and results are not shared", () => {
	const state = passUntil(running([{ id: "a" }]), "a", "impl-review").state;
	const stray = recordReview(state, cfg, "impl-review", "a", "nope", failed("x"), NOW);
	assert.deepEqual(stray, { state, effects: [] });
	const strayExit = recordExit(state, cfg, "impl", "a", "nope", { stage: "impl", data: localPlan }, NOW);
	assert.deepEqual(strayExit, { state, effects: [] });

	const start = recordSpawn(running([{ id: "a" }]), "impl", "a", "r");
	const plan = structuredClone(localPlan);
	const out = recordExit(start, cfg, "impl", "a", "r", { stage: "impl", data: plan }, NOW);
	plan.ports.push(1);
	assert.deepEqual(out.state.stories.a.plan?.ports, []);
	assert.equal(recordTests(state, cfg, "a", true, "ok").state.stories.a.stage, "impl-review");

	// A test run that ends after its story was dropped changes nothing.
	const testing = exit(passUntil(running([{ id: "a" }, { id: "b" }]), "a", "code").state, "code", "a", {}).state;
	const dropped = storyCommand(testing, cfg, "a", "drop").state;
	const late = recordTests(dropped, cfg, "a", false, "1 failing");
	assert.equal(late.state.stories.a.stage, "dropped");
	assert.equal(late.state.stories.a.rounds.code, undefined);
});

test("story ids must be plain and spec is reserved", () => {
	let state = startEpic("Add login", "epic", NOW, cfg.steps);
	state = exit(state, "spec", undefined, { summary: "s" }).state;
	state = review(state, "spec-review", undefined, passed).state;
	const bad = exit(state, "split", undefined, { stories: [{ id: "../x", title: "X", acceptance: [], dependsOn: [] }] });
	assert.equal(bad.state.phase, "split");
	assert.ok(notices(bad.effects).length > 0);
	const reserved = exit(state, "split", undefined, { stories: [{ id: "spec", title: "X", acceptance: [], dependsOn: [] }] });
	assert.equal(reserved.state.phase, "split");
	assert.ok(notices(reserved.effects).some((t) => t.includes("spec")));
	const proto = exit(state, "split", undefined, { stories: [{ id: "__proto__", title: "X", acceptance: [], dependsOn: [] }] });
	assert.equal(proto.state.phase, "split");
});

test("replan goes back to spec or split from approval", () => {
	const state = running([{ id: "a" }]);
	assert.throws(() => replan(state, "split"), /approval/);
	let atApproval = startEpic("Add login", "epic", NOW, cfg.steps);
	atApproval = exit(atApproval, "spec", undefined, { summary: "s" }).state;
	atApproval = review(atApproval, "spec-review", undefined, passed).state;
	atApproval = exit(atApproval, "split", undefined, { stories: [{ id: "a", title: "A", acceptance: [], dependsOn: [] }] }).state;
	const toSplit = replan(atApproval, "split");
	assert.equal(toSplit.phase, "split");
	assert.deepEqual(toSplit.stories, {});
	assert.deepEqual(toSplit.order, []);
	assert.equal(replan(atApproval, "spec").phase, "spec");
	const respec = replan({ ...atApproval, rounds: { spec: 2 }, extraRounds: { spec: 1 } }, "spec");
	assert.deepEqual([respec.rounds, respec.extraRounds], [{}, {}]);
	assert.throws(() => replan(startEpic("Add a flag", "small", NOW, cfg.steps), "spec"), /epic/);
});

// ---- uncommitted author work (I3) ----

/** Records an author run that left `detail` behind, at the story's current stage. */
function uncommitted(state: EpicState, id: string, detail = "uncommitted changes in src/a.ts"): Step {
	const stage = state.stories[id].stage;
	const runId = `r${++runs}`;
	return recordUncommitted(recordSpawn(state, stage, id, runId), cfg, stage, id, runId, detail);
}

test("an author that left its work uncommitted runs again, and a round of its loop is used", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "code").state;
	const out = uncommitted(state, "a");
	state = out.state;
	assert.equal(state.stories.a.stage, "code");
	assert.deepEqual(state.stories.a.running, []);
	assert.equal(state.stories.a.rounds.code, 1);
	assert.ok(!types(out.effects).includes("run-tests"), "no test run on an uncommitted tree");
	assert.match(notices(out.effects).join("\n"), /commit your work, and delete build or test output or add it to \.gitignore: uncommitted changes in src\/a\.ts/);
	assert.match(notices(out.effects).join("\n"), /code-writer \(code\)/);
});

test("the test writer's uncommitted work counts a tests round, the deslopper's a code round at deslop", () => {
	const tests = uncommitted(passUntil(running([{ id: "a" }]), "a", "tests").state, "a", "no commits beyond main");
	assert.equal(tests.state.stories.a.stage, "tests");
	assert.equal(tests.state.stories.a.rounds.tests, 1);
	const deslop = uncommitted(passUntil(running([{ id: "a" }]), "a", "deslop").state, "a");
	assert.equal(deslop.state.stories.a.stage, "deslop");
	assert.equal(deslop.state.stories.a.rounds.code, 1);
});

test("at the limit the story is stuck with no draft PR, and retry gives the same author another round", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "deslop").state;
	state.stories.a.rounds.code = roundsOf(findStep(cfg.steps, "code")!) - 1;
	const out = uncommitted(state, "a");
	state = out.state;
	assert.equal(state.stories.a.stage, "stuck");
	assert.deepEqual(state.stories.a.stuckAt, { loop: "code", stage: "deslop", commit: true });
	assert.ok(!types(out.effects).includes("open-pr"), "never push a dirty tree");
	assert.match(state.stories.a.stuckReason ?? "", /uncommitted changes in src\/a\.ts/);
	const retried = storyCommand(state, cfg, "a", "retry");
	assert.equal(retried.state.stories.a.stage, "deslop");
	assert.equal(retried.state.stories.a.extraRounds.code, 1);
	const passedOn = storyCommand(state, cfg, "a", "pass");
	assert.equal(passedOn.state.stories.a.stage, "deslop");
	assert.ok(types(passedOn.effects).includes("run-tests"), "passed work still gets its test run");
	const testsStuck = passUntil(running([{ id: "b" }]), "b", "tests").state;
	testsStuck.stories.b.rounds.tests = roundsOf(findStep(cfg.steps, "tests")!) - 1;
	const stuckTests = uncommitted(testsStuck, "b").state;
	assert.equal(storyCommand(stuckTests, cfg, "b", "retry").state.stories.b.stage, "tests");
	assert.equal(storyCommand(stuckTests, cfg, "b", "pass").state.stories.b.stage, "tests-review");
});

test("an uncommitted result for a story that moved on is ignored", () => {
	const state = passUntil(running([{ id: "a" }]), "a", "code").state;
	const runId = `r${++runs}`;
	const spawned = recordSpawn(state, "code", "a", runId);
	spawned.stories.a.stage = "dropped";
	const out = recordUncommitted(spawned, cfg, "code", "a", runId, "uncommitted changes in x");
	assert.equal(out.state.stories.a.stage, "dropped");
	assert.equal(out.state.stories.a.rounds.code, undefined);
});

// ---- runtime proof is checked, not trusted (I4) ----

test("a proof that says ok with no steps, or with another method than the plan's, is a failed proof", () => {
	for (const [data, why] of [
		[{ ...proofOk, steps: [] }, /ran no steps/],
		[{ ...proofOk, method: "sandbox" }, /method sandbox, but the plan says local/],
	] as const) {
		const at = passUntil(running([{ id: "a" }]), "a", "proof").state;
		const out = exit(at, "proof", "a", data);
		assert.equal(out.state.stories.a.stage, "code", JSON.stringify(data));
		assert.equal(out.state.stories.a.fixFor, "proof");
		assert.equal(out.state.stories.a.rounds.proof, 1);
		assert.equal(out.state.stories.a.proof, undefined);
		assert.match(notices(out.effects).join("\n"), why);
	}
});

test("a none plan without a reason does not skip the proof", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "code-review").state;
	state.stories.a.plan = { ...localPlan, proofMethod: "none", proofDetail: "  " };
	state = pass(state, "a").state;
	assert.equal(state.stories.a.stage, "proof");
	const out = exit(state, "proof", "a", proofOk);
	assert.equal(out.state.stories.a.stage, "code");
	assert.match(notices(out.effects).join("\n"), /the plan says none/);
});

// ---- runs that end with no result (M2) ----

function noResult(state: EpicState, id: string): Step {
	const stage = state.stories[id].stage;
	const runId = `r${++runs}`;
	return recordExit(recordSpawn(state, stage, id, runId), cfg, stage, id, runId, undefined, NOW);
}

test("a stage whose runs end with no result three times in a row is stuck; retry starts the count over", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "code-review").state;
	state = noResult(state, "a").state;
	state = noResult(state, "a").state;
	assert.equal(state.stories.a.stage, "code-review");
	const third = noResult(state, "a");
	state = third.state;
	assert.equal(state.stories.a.stage, "stuck");
	assert.deepEqual(state.stories.a.stuckAt, { loop: "code", stage: "code-review", noResult: true });
	assert.match(state.stories.a.stuckReason ?? "", /no result 3 times/);
	assert.ok(!types(third.effects).includes("open-pr"));
	const retried = storyCommand(state, cfg, "a", "retry").state;
	assert.equal(retried.stories.a.stage, "code-review");
	assert.equal(noResult(retried, "a").state.stories.a.stage, "code-review", "the count started over");
	assert.equal(storyCommand(state, cfg, "a", "pass").state.stories.a.stage, "proof");
});

test("a result between no-result runs starts the count over", () => {
	let state = passUntil(running([{ id: "a" }]), "a", "tests").state;
	state = noResult(state, "a").state;
	state = noResult(state, "a").state;
	state = pass(state, "a").state;
	assert.equal(state.stories.a.stage, "tests-review");
	state = noResult(state, "a").state;
	state = noResult(state, "a").state;
	assert.equal(state.stories.a.stage, "tests-review");
});

test("a container epic stores a compose plan as none and skips the proof", () => {
	const compose: PlanResult = { ...localPlan, proofDetail: "docker compose up" };
	let state = running([{ id: "a" }]);
	state.isolation = "container";
	const { state: at, seen } = passUntil(state, "a", "pr", compose);
	assert.equal(at.stories.a.plan?.proofMethod, "none");
	assert.ok(!seen.includes("proof"), seen.join(" > "));
	// A plain epic keeps the plan as written.
	state = running([{ id: "a" }]);
	assert.equal(passUntil(state, "a", "proof", compose).state.stories.a.plan?.proofDetail, "docker compose up");
});
