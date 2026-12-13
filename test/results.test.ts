import test from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { schemaForStage, validatePlan, type PlanResult } from "../extensions/pstack/results.ts";

const harness = { what: "w", simulates: "s", evidence: "e", whyNotNone: "n", size: "small", location: "test/h.ts" };
const local: PlanResult = { summary: "s", proofMethod: "local", proofDetail: "npm test", ports: [] };
const config = { ...DEFAULT_WORKFLOW, sandboxes: { databricks: ["dev-sandbox"] } };

test("none needs a reason", () => {
	const problems = validatePlan({ ...local, proofMethod: "none", proofDetail: "" }, config);
	assert.equal(problems.length, 1);
});

test("sandbox target must be configured", () => {
	const problems = validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "prod" }, config);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /prod/);
	assert.equal(validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job" }, config).length, 1);
	assert.deepEqual(validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "dev-sandbox" }, config), []);
});

test("harness case must be complete", () => {
	const problems = validatePlan({ ...local, harness: { ...harness, evidence: "" } }, config);
	assert.equal(problems.length, 1);
	assert.match(problems[0], /evidence/);
});

test("valid local plan has no problems", () => {
	assert.deepEqual(validatePlan({ ...local, harness }, config), []);
	assert.equal(validatePlan({ ...local, proofDetail: " " }, config).length, 1);
});

test("schemaForStage maps reviews", () => {
	assert.equal(Value.Check(schemaForStage("code-review"), { verdict: "pass", findings: [] }), true);
	assert.equal(Value.Check(schemaForStage("code-review"), { verdict: "maybe", findings: [] }), false);
	assert.equal(Value.Check(schemaForStage("curator"), { edits: [{ role: "a", content: "b" }] }), true);
});
