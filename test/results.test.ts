import test from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { CONTAINER_PROOF, schemaForResult, validatePlan, type PlanResult } from "../extensions/pstack/results.ts";

const harness = { what: "w", simulates: "s", evidence: "e", whyNotNone: "n", size: "small", location: "test/h.ts" };
const local: PlanResult = { summary: "s", proofMethod: "local", proofDetail: "npm test", ports: [] };
const config = { ...DEFAULT_WORKFLOW, sandboxes: { databricks: ["dev-sandbox"] } };

test("none needs a reason", () => {
	const problems = validatePlan({ ...local, proofMethod: "none", proofDetail: "" }, config, "plain").problems;
	assert.equal(problems.length, 1);
});

test("sandbox target must be configured", () => {
	const problems = validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "prod" }, config, "plain").problems;
	assert.equal(problems.length, 1);
	assert.match(problems[0], /prod/);
	assert.equal(validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job" }, config, "plain").problems.length, 1);
	assert.deepEqual(validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "dev-sandbox" }, config, "plain").problems, []);
});

test("harness case must be complete", () => {
	const problems = validatePlan({ ...local, harness: { ...harness, evidence: "" } }, config, "plain").problems;
	assert.equal(problems.length, 1);
	assert.match(problems[0], /evidence/);
});

test("valid local plan has no problems", () => {
	assert.deepEqual(validatePlan({ ...local, harness }, config, "plain").problems, []);
	assert.equal(validatePlan({ ...local, proofDetail: " " }, config, "plain").problems.length, 1);
});

test("schemaForResult maps reviews", () => {
	assert.equal(Value.Check(schemaForResult("review"), { verdict: "pass", findings: [] }), true);
	assert.equal(Value.Check(schemaForResult("review"), { verdict: "maybe", findings: [] }), false);
	assert.equal(Value.Check(schemaForResult("curator"), { edits: [{ role: "a", content: "b" }] }), true);
});

const REASON = "needs a container engine, which isolated agents do not have";

test("in a container epic a compose proof becomes none with the fixed reason", () => {
	for (const detail of ["docker compose up && curl localhost", "podman run app", "compose up -d"]) {
		const out = validatePlan({ ...local, proofDetail: detail }, config, "container");
		assert.deepEqual(out.problems, []);
		assert.equal(out.plan.proofMethod, "none");
		assert.equal(out.plan.proofDetail, REASON);
	}
	assert.equal(validatePlan({ ...local, proofDetail: "npm run e2e" }, config, "container").plan.proofMethod, "local");
});

test("in a container epic a sandbox proof becomes none", () => {
	const out = validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "dev-sandbox" }, config, "container");
	assert.deepEqual(out.problems, []);
	assert.equal(out.plan.proofMethod, "none");
	assert.equal(out.plan.proofDetail, REASON);
	assert.equal(out.plan.sandboxTarget, undefined);
	// Even an unlisted target is no problem: the proof is not run.
	assert.deepEqual(validatePlan({ ...local, proofMethod: "sandbox", proofDetail: "job", sandboxTarget: "prod" }, config, "container").problems, []);
});

test("in a plain epic nothing changes", () => {
	const compose = { ...local, proofDetail: "docker compose up" };
	assert.deepEqual(validatePlan(compose, config, "plain"), { plan: compose, problems: [] });
	const sandbox = { ...local, proofMethod: "sandbox" as const, proofDetail: "job", sandboxTarget: "dev-sandbox" };
	assert.deepEqual(validatePlan(sandbox, config, "plain"), { plan: sandbox, problems: [] });
});

test("CONTAINER_PROOF matches proofs that start a container and not a compose() function", () => {
	for (const yes of ["Docker Compose up", "docker-compose up", "podman-compose run", "Podman run", "a Dockerfile build", "testcontainers", "kind create cluster", "kubectl apply", "compose.yaml"]) {
		assert.match(yes, CONTAINER_PROOF);
	}
	for (const no of ["run the compose() unit test", "lodash compose", "compose the request body", "be kind to users"]) {
		assert.doesNotMatch(no, CONTAINER_PROOF);
	}
	assert.equal(validatePlan({ ...local, proofDetail: "Docker Compose up" }, config, "container").plan.proofMethod, "none");
});
