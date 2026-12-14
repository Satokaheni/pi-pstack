import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { briefPaths, extensionFacts, rolePrompt, workflowBrief } from "../extensions/pstack/briefs.ts";
import { ContainerSandbox } from "../extensions/pstack/container.ts";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";
import { epicDir, lessonsFile } from "../extensions/pstack/store.ts";
import { startEpic, type EpicState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS, type Steps } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { SMALL, withSteps } from "./workflow-helpers.ts";

/** SMALL with a security review of the code after its own review, and a review of the plan. */
const STEPS: Steps = {
	project: SMALL.project,
	story: [
		SMALL.story[0],
		{ id: "plan-check", kind: "review", agent: "plan-reviewer", onFail: "plan", sizes: ["small", "epic"] },
		...SMALL.story.slice(1, 4),
		{ id: "security", kind: "review", agent: "security-reviewer", onFail: "code" },
		...SMALL.story.slice(4),
	],
};
const config = { ...withSteps(DEFAULT_WORKFLOW, STEPS), sandboxes: { databricks: ["dev-sandbox"] } };

function facts(step: string, state: EpicState = startEpic("Add a flag", "small", Date.UTC(2026, 11, 13), STEPS)): string {
	return extensionFacts({
		state,
		config,
		mainRoot: "/repo",
		step,
		story: "s1",
		testCommand: "npm test",
		lessonsPath: "/repo/lessons.md",
		roleFiles: ["/agents/curator.md"],
		userAgentsDir: "/home/agents",
	});
}

test("a security review step gets test facts", () => {
	assert.match(facts("security"), /Test command: npm test\./);
	assert.match(facts("review"), /Test command: npm test\./);
	assert.match(facts("code"), /Test command: npm test\./);
	assert.doesNotMatch(facts("plan"), /Test command/);
	assert.doesNotMatch(facts("proof"), /Test command/);
});

test("facts follow the step's kind, whatever its id", () => {
	assert.match(facts("plan"), /Write the plan to .*plan.*s1\.md\./);
	assert.match(facts("code"), /The plan: /);
	for (const step of ["plan", "plan-check", "proof"]) assert.match(facts(step), /Allowed sandbox targets \(workflow\.json\): databricks: dev-sandbox\./, step);
	for (const step of ["code", "review", "security"]) assert.doesNotMatch(facts(step), /sandbox targets/, step);
	assert.match(facts("proof"), /Proof folder: .*s1.*Save every log/);
	assert.doesNotMatch(facts("security"), /Proof folder/);
});

test("spec and curate facts are keyed by kind", () => {
	const steps: Steps = {
		project: [
			{ id: "design", kind: "spec", agent: "spec-planner", sizes: ["epic"] },
			{ id: "split", kind: "split", agent: "story-splitter", sizes: ["epic"] },
			...SMALL.project,
			{ id: "lessons", kind: "curate", agent: "curator" },
		],
		story: SMALL.story,
	};
	const state = startEpic("Big thing", "epic", Date.UTC(2026, 11, 13), steps);
	const at = (step: string) =>
		extensionFacts({ state, config, mainRoot: "/repo", step, story: undefined, testCommand: undefined, lessonsPath: "/repo/lessons.md", roleFiles: ["/agents/curator.md"], userAgentsDir: "/home/agents" });
	assert.match(at("design"), /Write the spec to .*spec\.md\./);
	assert.match(at("split"), /The spec: /);
	assert.match(at("lessons"), /Lessons file: \/repo\/lessons\.md/);
	assert.doesNotMatch(at("design"), /Lessons file/);
});

test("the default workflow pins which steps get the test command and the sandbox line", () => {
	const testCommand = ["tests", "tests-review", "code", "code-review", "deslop", "thermo", "interrogate"];
	const sandbox = ["impl", "impl-review", "proof"];
	const state = startEpic("Add a flag", "small", Date.UTC(2026, 11, 13), DEFAULT_STEPS);
	const defaults = { ...DEFAULT_WORKFLOW, sandboxes: { databricks: ["dev-sandbox"] } };
	for (const { id } of [...DEFAULT_STEPS.project, ...DEFAULT_STEPS.story]) {
		const text = extensionFacts({ state, config: defaults, mainRoot: "/repo", step: id, story: "s1", testCommand: "npm test", lessonsPath: "/repo/lessons.md", roleFiles: [], userAgentsDir: "/home/agents" });
		assert.equal(text.includes("Test command:"), testCommand.includes(id), `${id}: test command`);
		assert.equal(text.includes("Allowed sandbox targets"), sandbox.includes(id), `${id}: sandbox line`);
	}
});

test("workflowBrief lists the steps in order", () => {
	const text = workflowBrief(SMALL);
	assert.match(text, /^## This repository's workflow/);
	const lines = text.split("\n");
	const lint = lines.find((line) => line.startsWith("lint "));
	assert.ok(lint, text);
	for (const part of ["check", "the extension", "npm run lint"]) assert.ok(lint.includes(part), `${part} in ${lint}`);
	assert.equal(lint, "lint — check — the extension — on fail: code — runs: npm run lint");
	const ids = lines.map((line) => line.split(" — ")[0]).filter((id) => [...SMALL.project, ...SMALL.story].some((step) => step.id === id));
	assert.deepEqual(ids, ["approval", "plan", "code", "lint", "review", "proof", "pr"]);
	assert.ok(lines.includes("plan — plan — planner — sizes: small, epic"), text);
	assert.ok(lines.includes("code — write — coder — tested"), text);
	const defaults = workflowBrief(DEFAULT_STEPS).split("\n");
	const line = (id: string) => defaults.find((l) => l.startsWith(`${id} `));
	assert.equal(line("interrogate"), "interrogate — review — interrogator-a and interrogator-b — on fail: code — sizes: small, epic — risky stories only — reruns tests");
	assert.equal(line("tests"), "tests — write — test-writer — sizes: small, epic — purpose: tests");
	assert.equal(line("code"), "code — write — code-writer — tested — sends back to: tests-review");
	assert.equal(line("deslop"), "deslop — write — deslopper — on fail: code — sizes: small, epic — purpose: cleanup — tested");
	assert.match(text, /For epic work, no story step runs before the plan is approved\. For small work, only the plan step and the reviews right after it run before approval\./);
	assert.match(text, /merge/i);
	assert.match(text, /rubber duck/);
});

test("a review step's facts state the proof rule its rerunTests setting applies", () => {
	// review reruns the tests; security does not.
	assert.match(facts("review"), /Proof rule: .*names a test command .*the extension reruns/);
	assert.doesNotMatch(facts("review"), /file location and the change/);
	assert.match(facts("security"), /Proof rule: .*names the file location and the change/);
	assert.doesNotMatch(facts("security"), /reruns/);
	for (const step of ["plan", "code", "proof"]) assert.doesNotMatch(facts(step), /Proof rule/, step);
	const state = startEpic("Big thing", "epic", Date.UTC(2026, 11, 13), DEFAULT_STEPS);
	const projectReview = extensionFacts({ state, config: DEFAULT_WORKFLOW, mainRoot: "/repo", step: "spec-review", story: undefined, testCommand: undefined, lessonsPath: "", roleFiles: [], userAgentsDir: "" });
	assert.match(projectReview, /Proof rule: .*names the file location and the change/);
});

test("workflowBrief marks the review steps that rerun the tests", () => {
	const lines = workflowBrief(SMALL).split("\n");
	assert.ok(lines.includes("review — review — reviewer — on fail: code — reruns tests"), lines.join("\n"));
	const defaults = workflowBrief(DEFAULT_STEPS).split("\n");
	assert.ok(defaults.includes("code-review — review — code-reviewer — on fail: code — reruns tests"), defaults.join("\n"));
	assert.ok(defaults.includes("thermo — review — thermonuclear-reviewer — on fail: code — sizes: small, epic"), defaults.join("\n"));
});

const containerAt = (mainRoot: string, base: string, userAgents: string) =>
	new ContainerSandbox({
		engine: "docker",
		enginePath: "/usr/bin/docker",
		image: "pstack-agent:abc",
		name: "pstack-0123456789ab-42",
		repoHash: "0123456789ab",
		mainRoot,
		outbox: join(base, "outbox"),
		briefs: join(base, "briefs"),
		readOnly: [{ host: userAgents, sandbox: "/roles/user" }],
		keys: {},
		outside: [],
	});

test("container briefs print sandbox paths", () => {
	const base = join(tmpdir(), "pstack-briefs");
	const mainRoot = join(base, "code", "repo");
	const userAgents = join(base, "home", ".pi", "agent", "pstack", "agents");
	const pkgDir = join(base, "pkg");
	const sandbox = containerAt(mainRoot, base, userAgents);
	const state = startEpic("Big thing", "epic", Date.UTC(2026, 11, 13), DEFAULT_STEPS);
	state.stories = { s1: { spec: { id: "s1", title: "One", acceptance: [], dependsOn: [] }, wave: 1, stage: "impl", rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [], worktree: "/work/trees/s1-one-a1", branch: "pstack/s1-one-a1", base: "main" } };
	const toPath = briefPaths(sandbox, mainRoot, state.slug, pkgDir);
	const at = (step: string, story: string | undefined) =>
		extensionFacts({
			state,
			config: DEFAULT_WORKFLOW,
			mainRoot,
			step,
			story,
			testCommand: undefined,
			lessonsPath: lessonsFile(mainRoot),
			roleFiles: [join(pkgDir, "agents", "curator.md"), join(userAgents, "mine.md"), join(mainRoot, ".pi", "pstack", "agents", "local.md")],
			userAgentsDir: userAgents,
			toPath,
		});
	const work = `/work/epics/${state.slug}`;
	assert.match(at("spec", undefined), new RegExp(`Write the spec to ${work}/spec\\.md\\.`));
	const plan = at("impl", "s1");
	assert.ok(plan.includes(`Write the plan to ${work}/plans/s1.md.`), plan);
	assert.ok(plan.includes("Worktree: /work/trees/s1-one-a1, on branch pstack/s1-one-a1"), plan);
	assert.ok(at("proof", "s1").includes(`Proof folder: ${work}/proof/s1.`));
	const curate = at("curator", undefined);
	for (const line of ["Lessons file: /src/.pi/pstack/lessons-learned.md", "- /opt/pstack/agents/curator.md", "- /roles/user/mine.md", "- /src/.pi/pstack/agents/local.md", "user copies in /roles/user."]) {
		assert.ok(curate.includes(line), `${line} in\n${curate}`);
	}
	for (const text of [plan, curate]) assert.ok(!text.includes(base), "no host path is printed");
	const role = { name: "impl-planner", description: "", model: "m", readonly: false, kind: "author" as const, skills: ["writing-plans"], instructions: "Plan.", source: "x" };
	assert.match(rolePrompt(role, pkgDir, "", toPath), /- \/opt\/pstack\/skills\/writing-plans\/SKILL\.md/);

	// Plain mode names host paths as they are.
	const plain = briefPaths(new PlainSandbox({ runCommand: async () => ({ code: 0, output: "", timedOut: false }), exec: async () => ({ stdout: "", stderr: "" }), createWorktree: async () => ({ branch: "b", dir: "d" }) }), mainRoot, state.slug, pkgDir);
	assert.equal(plain(join(epicDir(mainRoot, state.slug), "spec.md")), join(epicDir(mainRoot, state.slug), "spec.md"));
	assert.equal(rolePrompt(role, pkgDir, "", plain), rolePrompt(role, pkgDir, ""));
});

test("a container worktree is printed as it is, even with a checkout at /work", () => {
	// A POSIX host whose checkout is /work: mapping /work/trees/x through the checkout would print /src/trees/x.
	const sandbox = containerAt("/work", join(tmpdir(), "pstack-briefs-work"), "/home/u/.pi/agent/pstack/agents");
	const state = startEpic("Add a flag", "small", Date.UTC(2026, 11, 13), DEFAULT_STEPS);
	state.stories = { s1: { spec: { id: "s1", title: "One", acceptance: [], dependsOn: [] }, wave: 1, stage: "code", rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [], worktree: "/work/trees/s1-one-a1", branch: "pstack/s1-one-a1", base: "main" } };
	const text = extensionFacts({ state, config: DEFAULT_WORKFLOW, mainRoot: "/work", step: "code", story: "s1", testCommand: "npm test", lessonsPath: "", roleFiles: [], userAgentsDir: "", toPath: briefPaths(sandbox, "/work", state.slug, "/opt/pkg") });
	assert.ok(text.includes("Worktree: /work/trees/s1-one-a1, on branch pstack/s1-one-a1"), text);
});

test("container briefs tell planners and provers which proofs are unavailable", () => {
	const line = "Agents run in an isolated container: proofs that start a container (podman, docker, compose) and sandbox targets are not available. Plan those as none with the reason: needs a container engine, which isolated agents do not have.";
	const container = startEpic("Add a flag", "small", Date.UTC(2026, 11, 13), STEPS, "container");
	const plain = startEpic("Add a flag", "small", Date.UTC(2026, 11, 13), STEPS);
	for (const state of [container, plain]) {
		state.stories = { s1: { spec: { id: "s1", title: "One", acceptance: [], dependsOn: [] }, wave: 1, stage: "plan", rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [] } };
	}
	for (const step of ["plan", "plan-check", "proof"]) {
		assert.ok(facts(step, container).includes(line), `${step} in a container epic`);
		assert.ok(!facts(step, plain).includes(line), `${step} in a plain epic`);
	}
	assert.ok(!facts("code", container).includes(line));
});
