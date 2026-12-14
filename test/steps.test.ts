import assert from "node:assert/strict";
import { test } from "node:test";
import {
	agentProblems,
	appliesTo,
	counterFor,
	DEFAULT_STEPS,
	failTarget,
	findStep,
	legacyFields,
	phaseOf,
	resultKindOf,
	type Step,
	type Steps,
	workflowProblems,
} from "../extensions/pstack/steps.ts";
import { SMALL } from "./workflow-helpers.ts";

type List = "project" | "story";

/** The default steps with one change applied to a copy. */
function changed(edit: (steps: Steps) => void, base: Steps = DEFAULT_STEPS): Steps {
	const steps = structuredClone(base);
	edit(steps);
	return steps;
}

const patch = (list: List, id: string, fields: Partial<Step>) => (steps: Steps) => {
	const step = steps[list].find((s) => s.id === id);
	assert.ok(step, `no step ${id}`);
	Object.assign(step, fields);
};
const unset = (list: List, id: string, field: keyof Step) => (steps: Steps) => {
	const step = steps[list].find((s) => s.id === id);
	assert.ok(step, `no step ${id}`);
	delete step[field];
};
const remove = (list: List, id: string) => (steps: Steps) => {
	steps[list] = steps[list].filter((s) => s.id !== id);
};
const insertBefore = (list: List, before: string, step: Step) => (steps: Steps) => {
	const at = steps[list].findIndex((s) => s.id === before);
	assert.ok(at >= 0, `no step ${before}`);
	steps[list].splice(at, 0, step);
};
const move = (list: List, id: string, before: string) => (steps: Steps) => {
	const step = steps[list].find((s) => s.id === id);
	assert.ok(step, `no step ${id}`);
	remove(list, id)(steps);
	insertBefore(list, before, step)(steps);
};

/** Asserts that some problem names the step (or list) and a word of the rule. */
function refused(steps: Steps, id: string, word: string) {
	const problems = workflowProblems(steps);
	assert.ok(
		problems.some((p) => p.includes(id) && p.includes(word)),
		`expected a problem naming ${id} and ${word}, got ${JSON.stringify(problems)}`,
	);
}

test("default steps pass every rule", () => {
	assert.deepEqual(workflowProblems(DEFAULT_STEPS), []);
});

test("the legacy view of the default matches today", () => {
	assert.deepEqual(legacyFields(DEFAULT_STEPS), {
		roles: {
			spec: "spec-planner",
			"spec-review": "spec-reviewer",
			split: "story-splitter",
			issues: "issue-writer",
			impl: "impl-planner",
			"impl-review": "impl-reviewer",
			tests: "test-writer",
			"tests-review": "test-reviewer",
			code: "code-writer",
			"code-review": "code-reviewer",
			proof: "runtime-prover",
			deslop: "deslopper",
			thermo: "thermonuclear-reviewer",
			interrogate: ["interrogator-a", "interrogator-b"],
			curator: "curator",
		},
		maxRounds: { spec: 3, impl: 3, tests: 3, code: 3, proof: 3, thermo: 3, interrogate: 2 },
		trackIssues: true,
		interrogateRisky: true,
		curator: true,
	});
});

test("the legacy view follows removed and patched steps", () => {
	const legacy = legacyFields(changed((s) => {
		remove("project", "issues")(s);
		remove("project", "curator")(s);
		remove("story", "interrogate")(s);
		patch("story", "code", { rounds: 5, agent: "my-coder" })(s);
	}));
	assert.equal(legacy.trackIssues, false);
	assert.equal(legacy.curator, false);
	assert.equal(legacy.interrogateRisky, false);
	assert.equal(legacy.maxRounds.code, 5);
	assert.equal(legacy.roles.code, "my-coder");
});

test("the design's small example loads", () => {
	assert.deepEqual(workflowProblems(SMALL), []);
});

test("counters follow the round rules", () => {
	const expected: Record<string, string> = {
		"spec-review": "spec",
		"impl-review": "impl",
		"tests-review": "tests",
		"code-review": "code",
		code: "code",
		deslop: "code",
		proof: "proof",
		thermo: "thermo",
		interrogate: "interrogate",
	};
	for (const [id, counter] of Object.entries(expected)) assert.equal(counterFor(DEFAULT_STEPS, id), counter, id);
});

test("fail targets follow the step kinds", () => {
	assert.equal(failTarget(DEFAULT_STEPS, "code-review"), "code");
	assert.equal(failTarget(DEFAULT_STEPS, "proof"), "code");
	assert.equal(failTarget(DEFAULT_STEPS, "code"), "code");
	assert.equal(failTarget(DEFAULT_STEPS, "deslop"), "code");
	assert.equal(failTarget(DEFAULT_STEPS, "impl"), "impl");
	assert.equal(failTarget(DEFAULT_STEPS, "spec"), "spec");
	assert.equal(failTarget(SMALL, "lint"), "code");
});

test("phases", () => {
	const phase = (id: string) => phaseOf(findStep(DEFAULT_STEPS, id)!);
	assert.equal(phase("approval"), "awaiting-approval");
	assert.equal(phase("curator"), "curate");
	assert.equal(phase("split"), "split");
});

test("result kinds follow the step kinds", () => {
	const kind = (steps: Steps, id: string) => resultKindOf(findStep(steps, id)!);
	assert.equal(kind(DEFAULT_STEPS, "spec"), "done");
	assert.equal(kind(DEFAULT_STEPS, "spec-review"), "review");
	assert.equal(kind(DEFAULT_STEPS, "split"), "stories");
	assert.equal(kind(DEFAULT_STEPS, "issues"), "issues");
	assert.equal(kind(DEFAULT_STEPS, "curator"), "curator");
	assert.equal(kind(DEFAULT_STEPS, "impl"), "plan");
	assert.equal(kind(DEFAULT_STEPS, "tests"), "tests");
	assert.equal(kind(DEFAULT_STEPS, "code"), "code");
	assert.equal(kind(DEFAULT_STEPS, "deslop"), "done");
	assert.equal(kind(DEFAULT_STEPS, "proof"), "proof");
	assert.equal(kind(DEFAULT_STEPS, "approval"), undefined);
	assert.equal(kind(DEFAULT_STEPS, "pr"), undefined);
	assert.equal(kind(SMALL, "lint"), undefined);
});

test("sizes and risky decide where a step applies", () => {
	const step = (id: string) => findStep(DEFAULT_STEPS, id)!;
	assert.equal(appliesTo(step("code"), "tiny", false), true);
	assert.equal(appliesTo(step("tests"), "tiny", false), false);
	assert.equal(appliesTo(step("tests"), "small", false), true);
	assert.equal(appliesTo(step("interrogate"), "epic", false), false);
	assert.equal(appliesTo(step("interrogate"), "epic", true), true);
	assert.equal(appliesTo(step("interrogate"), "tiny", true), false);
});

test("agent problems name unknown roles", () => {
	const roles = new Set(["planner", "coder", "runtime-prover"]);
	const problems = agentProblems(SMALL, roles);
	assert.equal(problems.length, 1);
	assert.ok(problems[0].includes("review") && problems[0].includes("reviewer"), problems[0]);
	assert.deepEqual(agentProblems(SMALL, new Set([...roles, "reviewer"])), []);
});

test("refuses duplicate ids", () => {
	refused(changed(patch("story", "deslop", { id: "code" })), "code", "duplicate");
	refused(changed(patch("story", "pr", { id: "spec" })), "spec", "duplicate");
});

test("refuses ids outside the pattern", () => {
	refused(changed(patch("story", "deslop", { id: "Deslop_2" })), "Deslop_2", "id");
	refused(changed(patch("story", "deslop", { id: "-deslop" })), "-deslop", "id");
});

test("refuses reserved ids", () => {
	refused(changed(patch("story", "deslop", { id: "done" })), "done", "reserved");
	refused(changed(patch("project", "curator", { id: "curate" })), "curate", "reserved");
});

test("refuses a kind in the wrong list", () => {
	refused(changed(insertBefore("story", "pr", { id: "resplit", kind: "split", agent: "story-splitter" })), "resplit", "project");
	refused(changed(insertBefore("project", "curator", { id: "early", kind: "write", agent: "code-writer" })), "early", "story");
});

test("refuses a missing or misplaced agent", () => {
	refused(changed(unset("story", "code-review", "agent")), "code-review", "agent");
	refused(changed(patch("project", "approval", { agent: "approver" })), "approval", "agent");
	refused(changed(patch("story", "pr", { agent: "pusher" })), "pr", "agent");
	refused(changed(patch("story", "code", { agent: ["a", "b"] })), "code", "agent");
	refused(changed(patch("story", "code-review", { agent: [] })), "code-review", "agent");
});

test("refuses a missing, misplaced or wrong onFail", () => {
	refused(changed(unset("story", "code-review", "onFail")), "code-review", "onFail");
	refused(changed(unset("story", "proof", "onFail")), "proof", "onFail");
	refused(changed(patch("story", "impl", { onFail: "impl" })), "impl", "onFail");
	refused(changed(patch("project", "split", { onFail: "spec" })), "split", "onFail");
	refused(changed(patch("story", "code-review", { onFail: "deslop" })), "code-review", "onFail");
	refused(changed(patch("story", "code-review", { onFail: "tests-review" })), "code-review", "onFail");
	refused(changed(patch("story", "code-review", { onFail: "spec" })), "code-review", "onFail");
	refused(changed(patch("story", "code-review", { onFail: "nowhere" })), "code-review", "onFail");
	refused(changed(patch("story", "tests", { onFail: "code" })), "tests", "onFail");
});

test("a write step's onFail may name itself or an earlier write", () => {
	assert.deepEqual(workflowProblems(changed(patch("story", "code", { onFail: "code" }))), []);
	assert.deepEqual(workflowProblems(changed(patch("story", "deslop", { onFail: "tests" }))), []);
});

test("refuses an onFail target that doesn't run wherever its step runs", () => {
	assert.deepEqual(workflowProblems(DEFAULT_STEPS), []);
	const lintToPlan = changed(patch("story", "lint", { onFail: "plan" }), SMALL);
	refused(lintToPlan, "lint", "onFail");
	refused(lintToPlan, "lint", "tiny");
	// A write step's own onFail names a target its failed test run goes to: the same rule holds.
	refused(changed(patch("story", "code", { onFail: "tests" })), "code", "tiny");
	const riskyFix = changed((steps) => {
		insertBefore("story", "proof", { id: "harden", kind: "write", agent: "code-writer", when: "risky", sizes: ["small", "epic"] })(steps);
		insertBefore("story", "proof", { id: "harden-review", kind: "review", agent: "code-reviewer", onFail: "harden", sizes: ["small", "epic"] })(steps);
	});
	refused(riskyFix, "harden-review", "onFail");
	refused(riskyFix, "harden-review", "risky");
	// sendBackTo is not held to the rule: the default code writer (every size) sends back to tests-review (small and epic).
	assert.deepEqual(workflowProblems(changed(patch("story", "code", { sendBackTo: "tests-review" }))), []);
});

test("refuses a misplaced or wrong sendBackTo", () => {
	refused(changed(patch("story", "tests", { sendBackTo: "impl-review" })), "tests", "sendBackTo");
	refused(changed(patch("story", "deslop", { sendBackTo: "tests-review" })), "deslop", "sendBackTo");
	refused(changed(patch("story", "code-review", { sendBackTo: "tests-review" })), "code-review", "sendBackTo");
	refused(changed(patch("story", "code", { sendBackTo: "code-review" })), "code", "sendBackTo");
	refused(changed(patch("story", "code", { sendBackTo: "tests" })), "code", "sendBackTo");
});

test("refuses a missing or misplaced command", () => {
	refused(changed(patch("story", "lint", { command: undefined }), SMALL), "lint", "command");
	refused(changed(unset("story", "lint", "command"), SMALL), "lint", "command");
	refused(changed(patch("story", "code-review", { command: "npm test" })), "code-review", "command");
});

test("refuses fields on the wrong kind", () => {
	refused(changed(patch("story", "code-review", { tested: true })), "code-review", "tested");
	refused(changed(patch("story", "proof", { purpose: "tests" })), "proof", "purpose");
	refused(changed(patch("story", "code", { rerunTests: true })), "code", "rerunTests");
	refused(changed(patch("story", "code", { afterFix: "return" })), "code", "afterFix");
	refused(changed(patch("story", "impl", { afterFix: "walk" })), "impl", "afterFix");
});

test("refuses rounds below 1 and empty sizes", () => {
	refused(changed(patch("story", "code", { rounds: 0 })), "code", "rounds");
	refused(changed(patch("story", "thermo", { sizes: [] })), "thermo", "sizes");
});

test("refuses a story list not ending in exactly one pr step", () => {
	refused(changed(remove("story", "pr")), "story", "pr");
	refused(changed(insertBefore("story", "code", { id: "early-pr", kind: "pr" })), "early-pr", "pr");
	refused(changed(move("story", "pr", "interrogate")), "pr", "pr");
});

test("rule 2: refuses a size with no plan then proof before pr", () => {
	refused(changed(remove("story", "proof")), "pr", "proof");
	refused(changed(patch("story", "proof", { sizes: ["epic"] })), "small", "proof");
	refused(changed(patch("story", "impl", { sizes: ["small"] })), "epic", "proof");
	refused(changed(move("story", "impl", "pr")), "pr", "proof");
	refused(changed(patch("story", "impl", { when: "risky" })), "pr", "proof");
});

test("rule 3: refuses cleanup before the proof", () => {
	refused(changed(move("story", "deslop", "proof")), "deslop", "cleanup");
	refused(changed(patch("story", "code", { purpose: "cleanup" }), SMALL), "code", "cleanup");
});

test("rule 5: refuses a missing, doubled or narrow approval", () => {
	refused(changed(remove("project", "approval")), "project", "approval");
	refused(changed(insertBefore("project", "issues", { id: "approval-2", kind: "approval" })), "approval-2", "approval");
	refused(changed(patch("project", "approval", { sizes: ["epic"] })), "approval", "approval");
	refused(changed(patch("project", "approval", { sizes: ["small"] })), "approval", "approval");
});

test("rule 5: refuses a split after approval and issues before it", () => {
	refused(changed(move("project", "split", "issues")), "split", "approval");
	refused(changed(move("project", "issues", "approval")), "issues", "approval");
});

test("a workflow with no split step is valid", () => {
	assert.deepEqual(workflowProblems(changed(remove("project", "split"))), []);
});

test("refuses more than one split, issues or curate step", () => {
	refused(changed(insertBefore("project", "approval", { id: "split-2", kind: "split", agent: "story-splitter" })), "split-2", "split");
	refused(changed(insertBefore("project", "curator", { id: "issues-2", kind: "issues", agent: "issue-writer" })), "issues-2", "issues");
	refused(changed((s) => s.project.push({ id: "curator-2", kind: "curate", agent: "curator" })), "curator-2", "curate");
});

test("refuses a curate step that isn't last", () => {
	refused(changed(move("project", "curator", "issues")), "curator", "last");
});

test("refuses when on project, plan and pr steps", () => {
	refused(changed(patch("project", "approval", { when: "risky" })), "approval", "when");
	refused(changed(patch("project", "spec-review", { when: "risky" })), "spec-review", "when");
	refused(changed(patch("story", "impl", { when: "risky" })), "impl", "when");
	refused(changed(patch("story", "pr", { when: "risky" })), "pr", "when");
	assert.deepEqual(workflowProblems(changed(patch("story", "thermo", { when: "risky" }))), []);
});

test("refuses sizes on the pr step", () => {
	refused(changed(patch("story", "pr", { sizes: ["tiny", "small"] })), "pr", "sizes");
	refused(changed(patch("story", "pr", { sizes: ["tiny", "small", "epic"] })), "pr", "sizes");
});

test("rule 3: refuses cleanup before any proof that applies to the size or story", () => {
	const story = (...middle: Step[]): Steps => ({
		project: SMALL.project,
		story: [
			{ id: "plan", kind: "plan", agent: "planner" },
			{ id: "code", kind: "write", agent: "coder" },
			...middle,
			{ id: "pr", kind: "pr" },
		],
	});
	const proof = (id: string, fields: Partial<Step> = {}): Step => ({ id, kind: "proof", agent: "runtime-prover", onFail: "code", ...fields });
	const cleanup = (fields: Partial<Step> = {}): Step => ({ id: "tidy", kind: "write", agent: "deslopper", purpose: "cleanup", sizes: ["small", "epic"], ...fields });
	assert.deepEqual(workflowProblems(story(proof("proof"), cleanup())), []);
	refused(story(proof("risky-proof", { when: "risky" }), cleanup(), proof("proof")), "tidy", "cleanup");
	refused(story(proof("epic-proof", { sizes: ["epic"] }), cleanup(), proof("small-proof", { sizes: ["small"] })), "tidy", "cleanup");
	refused(story(cleanup({ when: "risky" }), proof("proof")), "tidy", "cleanup");
});

test("refuses an empty agent name", () => {
	refused(changed(patch("story", "code", { agent: "" })), "code", "agent");
	refused(changed(patch("story", "interrogate", { agent: ["interrogator-a", ""] })), "interrogate", "agent");
});

test("rule 3: refuses a cleanup step that runs for tiny epics", () => {
	refused(changed(patch("story", "deslop", { sizes: ["tiny", "small", "epic"] })), "deslop", "tiny");
	refused(changed(unset("story", "deslop", "sizes")), "deslop", "tiny");
	assert.ok(workflowProblems(changed(unset("story", "deslop", "sizes"))).some((p) => p.includes("cleanup") && p.includes("tiny")));
});
