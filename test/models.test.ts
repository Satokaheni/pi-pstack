import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { resolveRoleModel, type ModelContext } from "../extensions/pstack/models.ts";
import { parseRole } from "../extensions/pstack/roles.ts";

const ctx = {
	modelRegistry: { getAvailable: () => [{ provider: "anthropic", id: "claude-haiku-4-5" }, { provider: "anthropic", id: "claude-opus-5" }] },
	model: { provider: "anthropic", id: "claude-opus-5" },
	thinkingLevel: "off",
} as unknown as ModelContext;

const role = parseRole("---\nname: r\ndescription: d\nmodel: anthropic/claude-opus-5\nthinking: high\nreadonly: true\nkind: reviewer\n---\nbody", "r.md");
assert.ok(role);

afterEach(() => delete process.env.PSTACK_SUBAGENT_MODEL);

test("under the pin a role keeps its thinking unless the pin names one", () => {
	process.env.PSTACK_SUBAGENT_MODEL = "anthropic/claude-haiku-4-5";
	assert.deepEqual(resolveRoleModel(role, ctx), { model: "anthropic/claude-haiku-4-5", thinking: "high" });
	process.env.PSTACK_SUBAGENT_MODEL = "anthropic/claude-haiku-4-5:off";
	assert.deepEqual(resolveRoleModel(role, ctx), { model: "anthropic/claude-haiku-4-5", thinking: "off" });
});

test("a pinned model Pi cannot run fails loudly for a role", () => {
	process.env.PSTACK_SUBAGENT_MODEL = "google/gemini-9";
	assert.throws(() => resolveRoleModel(role, ctx), /PSTACK_SUBAGENT_MODEL.*google\/gemini-9.*Pi cannot run/);
});
