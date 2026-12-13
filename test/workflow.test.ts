import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_WORKFLOW, loadWorkflow, parseWorkflow } from "../extensions/pstack/workflow.ts";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("partial file keeps defaults", () => {
	const config = parseWorkflow('{"maxRounds":{"code":5}}', "test.json");
	assert.equal(config.maxRounds.code, 5);
	assert.equal(config.maxRounds.thermo, 3);
});

test("bad field names its path", () => {
	assert.throws(
		() => parseWorkflow('{"maxRounds":{"code":"x"}}', "bad.json"),
		(err: Error) => err.message.includes("/maxRounds/code") && err.message.includes("bad.json"),
	);
});

test("arrays replace and nested objects merge", () => {
	const config = parseWorkflow('{"roles":{"interrogate":["solo"]},"sandboxes":{"a":["x"]}}', "t.json");
	assert.deepEqual(config.roles.interrogate, ["solo"]);
	assert.equal(config.roles.code, "code-writer");
	assert.deepEqual(config.sandboxes, { a: ["x"] });
});

test("package workflow.json equals defaults", () => {
	const text = fs.readFileSync(path.join(pkgDir, "workflow.json"), "utf8");
	assert.deepEqual(parseWorkflow(text, "workflow.json"), DEFAULT_WORKFLOW);
});

test("loadWorkflow takes the first dir with a file, else defaults", () => {
	const a = fs.mkdtempSync(path.join(os.tmpdir(), "wf-a-"));
	const b = fs.mkdtempSync(path.join(os.tmpdir(), "wf-b-"));
	assert.deepEqual(loadWorkflow([a, b]), DEFAULT_WORKFLOW);
	fs.writeFileSync(path.join(b, "workflow.json"), '{"maxParallelStories":7}');
	assert.equal(loadWorkflow([a, b]).maxParallelStories, 7);
	fs.writeFileSync(path.join(a, "workflow.json"), '{"autoMode":true}');
	const first = loadWorkflow([a, b]);
	assert.equal(first.autoMode, true);
	assert.equal(first.maxParallelStories, 3);
});

test("unknown keys are rejected and named", () => {
	assert.throws(
		() => parseWorkflow('{"maxRound":{"code":5}}', "typo.json"),
		(err: Error) => err.message.includes("typo.json") && err.message.includes("maxRound"),
	);
	assert.throws(
		() => parseWorkflow('{"maxRounds":{"cod":5}}', "typo.json"),
		(err: Error) => err.message.includes("/maxRounds") && err.message.includes("cod"),
	);
	assert.throws(
		() => parseWorkflow('{"roles":{"codee":"x"}}', "typo.json"),
		(err: Error) => err.message.includes("/roles") && err.message.includes("codee"),
	);
});

test("workflow default has rubberDuck map", () => {
	assert.deepEqual(DEFAULT_WORKFLOW.rubberDuck, { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic" });
	// The map is open: a user adds a provider, and the defaults stay.
	const config = parseWorkflow('{"rubberDuck":{"google":"rubber-duck-anthropic"}}', "t.json");
	assert.deepEqual(config.rubberDuck, { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic", google: "rubber-duck-anthropic" });
	assert.throws(() => parseWorkflow('{"rubberDuck":{"google":3}}', "bad.json"), (err: Error) => err.message.includes("/rubberDuck"));
});
