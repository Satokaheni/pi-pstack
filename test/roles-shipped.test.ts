import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../extensions/pstack/frontmatter.ts";
import { loadRoles } from "../extensions/pstack/roles.ts";
import { agentsOf } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const stageRoles = [...DEFAULT_WORKFLOW.steps.project, ...DEFAULT_WORKFLOW.steps.story].flatMap(agentsOf);

test("every default stage role ships", () => {
	const roles = loadRoles([pkgDir]);
	for (const name of stageRoles) {
		const role = roles.get(name);
		assert.ok(role, `agents/ has no role named ${name}`);
		assert.ok(role.instructions.includes("submit_result"), `${name} never mentions submit_result`);
		if (role.kind === "reviewer" || name === "runtime-prover") {
			assert.equal(role.readonly, true, `${name} must be readonly`);
		}
	}
});

test("default roles use the spec's models and thinking", () => {
	const expected: Record<string, [kind: string, model: string, thinking: string, readonly: boolean]> = {
		"spec-planner": ["author", "anthropic/claude-opus-5", "high", false],
		"spec-reviewer": ["reviewer", "openai/gpt-6-sol", "high", true],
		"story-splitter": ["worker", "anthropic/claude-sonnet-5", "medium", true],
		"impl-planner": ["author", "anthropic/claude-opus-5", "high", false],
		"impl-reviewer": ["reviewer", "openai/gpt-6-sol", "high", true],
		"test-writer": ["author", "anthropic/claude-haiku-4-5", "off", false],
		"test-reviewer": ["reviewer", "openai/gpt-5.4-mini", "medium", true],
		"code-writer": ["author", "anthropic/claude-haiku-4-5", "off", false],
		"code-reviewer": ["reviewer", "openai/gpt-5.4-mini", "medium", true],
		deslopper: ["worker", "anthropic/claude-sonnet-5", "medium", false],
		"thermonuclear-reviewer": ["reviewer", "anthropic/claude-sonnet-5", "high", true],
		"interrogator-a": ["reviewer", "anthropic/claude-sonnet-5", "high", true],
		"interrogator-b": ["reviewer", "openai/gpt-6-sol", "high", true],
		"runtime-prover": ["worker", "anthropic/claude-sonnet-5", "medium", true],
		"issue-writer": ["worker", "anthropic/claude-haiku-4-5", "off", true],
		curator: ["worker", "anthropic/claude-sonnet-5", "medium", true],
		"rubber-duck-openai": ["worker", "openai/gpt-6-sol", "medium", true],
		"rubber-duck-anthropic": ["worker", "anthropic/claude-opus-5", "medium", true],
	};
	const roles = loadRoles([pkgDir]);
	assert.deepEqual([...roles.keys()].filter((name) => name in expected).sort(), Object.keys(expected).sort());
	for (const [name, [kind, model, thinking, readonly]] of Object.entries(expected)) {
		const role = roles.get(name);
		assert.ok(role);
		assert.deepEqual([role.kind, role.model, role.thinking, role.readonly], [kind, model, thinking, readonly], name);
	}
});

test("role skills ship, and bundled skills can be read by any model", () => {
	const roles = loadRoles([pkgDir]);
	assert.deepEqual(roles.get("deslopper")?.skills, ["deslop"]);
	assert.deepEqual(roles.get("thermonuclear-reviewer")?.skills, ["thermo-nuclear-code-quality-review"]);
	for (const role of roles.values()) {
		for (const skill of role.skills) {
			assert.ok(fs.existsSync(path.join(pkgDir, "skills", skill, "SKILL.md")), `${role.name} names missing skill ${skill}`);
		}
	}
	for (const skill of ["orchestrate", "deslop", "thermo-nuclear-code-quality-review"]) {
		const { data } = parseFrontmatter(fs.readFileSync(path.join(pkgDir, "skills", skill, "SKILL.md"), "utf8"));
		assert.equal(data.name, skill);
		assert.equal(data["disable-model-invocation"], undefined, `${skill} must be model-invocable`);
	}
});

test("duck roles ship", () => {
	const roles = loadRoles([pkgDir]);
	for (const [provider, name] of Object.entries(DEFAULT_WORKFLOW.rubberDuck)) {
		const role = roles.get(name);
		assert.ok(role, `agents/ has no role named ${name}`);
		assert.equal(role.readonly, true, `${name} must be readonly`);
		assert.notEqual(role.model.split("/")[0], provider, `${name} must come from a family other than ${provider}`);
		assert.ok(role.instructions.includes("submit_result"), `${name} never mentions submit_result`);
	}
});
