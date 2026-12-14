import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentsOf, DEFAULT_STEPS, findStep, roundsOf } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW, loadWorkflow, parseWorkflow } from "../extensions/pstack/workflow.ts";
import { SMALL } from "./workflow-helpers.ts";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageFile = fs.readFileSync(path.join(pkgDir, "workflow.json"), "utf8");

function tempDir(name: string, json?: unknown): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wf-${name}-`));
	if (json !== undefined) fs.writeFileSync(path.join(dir, "workflow.json"), typeof json === "string" ? json : JSON.stringify(json));
	return dir;
}

test("the default config carries the default steps", () => {
	assert.equal(DEFAULT_WORKFLOW.version, 2);
	assert.deepEqual(DEFAULT_WORKFLOW.steps, DEFAULT_STEPS);
	for (const key of ["roles", "maxRounds", "trackIssues", "interrogateRisky", "curator"]) assert.ok(!(key in DEFAULT_WORKFLOW), key);
});

test("partial file keeps defaults", () => {
	const config = parseWorkflow('{"maxParallelStories":5}', "test.json");
	assert.equal(config.maxParallelStories, 5);
	assert.equal(config.autoMode, false);
	assert.deepEqual(config.steps, DEFAULT_STEPS);
	assert.equal(roundsOf(findStep(config.steps, "code")!), 3);
});

test("bad field names its path", () => {
	assert.throws(
		() => parseWorkflow('{"maxParallelStories":"x"}', "bad.json"),
		(err: Error) => err.message.includes("/maxParallelStories") && err.message.includes("bad.json"),
	);
	assert.throws(
		() => parseWorkflow('{"story":[{"id":"pr","kind":"pr","rounds":"x"}]}', "bad.json"),
		(err: Error) => err.message.includes("/story/0/rounds") && err.message.includes("bad.json"),
	);
});

test("a file's step list replaces the default whole, and nested settings merge", () => {
	const config = parseWorkflow(JSON.stringify({ version: 2, story: SMALL.story, sandboxes: { a: ["x"] } }), "t.json");
	assert.deepEqual(config.steps.story, SMALL.story);
	assert.deepEqual(config.steps.project, DEFAULT_STEPS.project);
	assert.deepEqual(config.sandboxes, { a: ["x"] });
	assert.deepEqual(agentsOf(findStep(config.steps, "code")!), ["coder"]);
});

test("package workflow.json equals defaults", () => {
	assert.deepEqual(parseWorkflow(packageFile, "workflow.json"), DEFAULT_WORKFLOW);
});

test("old format refused", () => {
	for (const json of ['{"maxRounds":{"code":5}}', '{"roles":{"code":"x"}}', '{"trackIssues":false}', '{"interrogateRisky":false}', '{"curator":false}']) {
		assert.throws(
			() => parseWorkflow(json, "x.json"),
			(err: Error) => err.message.includes("x.json") && err.message.includes("old format") && err.message.includes("Workflow file"),
			json,
		);
	}
});

test("a version other than 2 is refused", () => {
	assert.throws(() => parseWorkflow('{"version":1}', "v.json"), (err: Error) => err.message.includes("v.json") && err.message.includes("version"));
	assert.equal(parseWorkflow('{"version":2}', "v.json").version, 2);
});

test("workflow.json accepts requireIsolation and isolation.image and rejects unknown isolation keys", () => {
	assert.equal(DEFAULT_WORKFLOW.requireIsolation, false);
	assert.deepEqual(DEFAULT_WORKFLOW.isolation, {});
	const config = parseWorkflow('{"requireIsolation":true,"isolation":{"image":"python:3.12"}}', "iso.json");
	assert.equal(config.requireIsolation, true);
	assert.deepEqual(config.isolation, { image: "python:3.12" });
	assert.throws(
		() => parseWorkflow('{"isolation":{"engine":"docker"}}', "iso.json"),
		(err: Error) => err.message.includes("iso.json") && err.message.includes("/isolation/engine"),
	);
	assert.throws(() => parseWorkflow('{"requireIsolation":"yes"}', "iso.json"), /requireIsolation/);
});

test("unknown keys are rejected and named", () => {
	assert.throws(
		() => parseWorkflow('{"maxRound":{"code":5}}', "typo.json"),
		(err: Error) => err.message.includes("typo.json") && err.message.includes("maxRound"),
	);
	assert.throws(
		() => parseWorkflow('{"story":[{"id":"pr","kind":"pr","agnt":"x"}]}', "typo.json"),
		(err: Error) => err.message.includes("/story/0") && err.message.includes("agnt"),
	);
	assert.throws(
		() => parseWorkflow('{"story":[{"id":"pr","kind":"merge"}]}', "typo.json"),
		(err: Error) => err.message.includes("/story/0/kind"),
	);
});

test("a file that breaks a rule is refused with the step and the rule", () => {
	const story = SMALL.story.filter((s) => s.id !== "proof");
	assert.throws(
		() => parseWorkflow(JSON.stringify({ story }), "r.json"),
		(err: Error) => err.message.startsWith("invalid workflow (r.json): ") && err.message.includes("pr") && err.message.includes("proof"),
	);
});

test("workflow default has rubberDuck map", () => {
	assert.deepEqual(DEFAULT_WORKFLOW.rubberDuck, { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic" });
	// The map is open: a user adds a provider, and the defaults stay.
	const config = parseWorkflow('{"rubberDuck":{"google":"rubber-duck-anthropic"}}', "t.json");
	assert.deepEqual(config.rubberDuck, { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic", google: "rubber-duck-anthropic" });
	assert.throws(() => parseWorkflow('{"rubberDuck":{"google":3}}', "bad.json"), (err: Error) => err.message.includes("/rubberDuck"));
});

test("loadWorkflow layers every file over the defaults", () => {
	const repo = tempDir("repo");
	const home = tempDir("home");
	assert.deepEqual(loadWorkflow([repo, home]), DEFAULT_WORKFLOW);
	fs.writeFileSync(path.join(home, "workflow.json"), '{"maxParallelStories":7,"autoMode":true}');
	assert.equal(loadWorkflow([repo, home]).maxParallelStories, 7);
	fs.writeFileSync(path.join(repo, "workflow.json"), '{"autoMode":false}');
	const layered = loadWorkflow([repo, home]);
	assert.equal(layered.autoMode, false);
	assert.equal(layered.maxParallelStories, 7);
});

test("a repo file inherits the machine's steps", () => {
	const repo = tempDir("repo", { autoMode: true });
	const home = tempDir("home", { version: 2, project: SMALL.project, story: SMALL.story });
	const pkg = tempDir("pkg", packageFile);
	const config = loadWorkflow([repo, home, pkg]);
	assert.equal(config.autoMode, true);
	assert.deepEqual(config.steps.story.map((s) => s.id), SMALL.story.map((s) => s.id));
	assert.deepEqual(config.steps.project, SMALL.project);
	assert.ok(!config.steps.project.some((s) => s.kind === "issues"));
});

test("a repo file's story list replaces the machine's whole", () => {
	const repo = tempDir("repo", { story: DEFAULT_STEPS.story });
	const home = tempDir("home", { version: 2, project: SMALL.project, story: SMALL.story });
	const config = loadWorkflow([repo, home]);
	assert.deepEqual(config.steps.story, DEFAULT_STEPS.story);
	assert.deepEqual(config.steps.project, SMALL.project);
});

test("a merged workflow that breaks a rule names the files used, most specific first", () => {
	// The machine drops the approval step; the repo only sets autoMode. The merge breaks rule 5.
	const repo = tempDir("repo", { autoMode: true });
	const empty = tempDir("empty");
	const home = tempDir("home", { project: [] });
	assert.throws(
		() => loadWorkflow([repo, empty, home]),
		(err: Error) =>
			err.message.startsWith(`invalid workflow (${path.join(repo, "workflow.json")}, ${path.join(home, "workflow.json")}): `) &&
			err.message.includes("approval"),
	);
});
