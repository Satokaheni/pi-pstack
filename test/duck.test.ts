import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path, { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { duckRoleFor, formatSecondOpinion } from "../extensions/pstack/duck.ts";
import { loadRoles } from "../extensions/pstack/roles.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import { ALL_MODELS, dirs, FakeManager, freshDirs, readState, removeDirs, saveSmall, setup, type SetupOptions } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OK = { code: 0, output: "ok", timedOut: false };
const ANTHROPIC = "anthropic/claude-opus-5";
const DISAGREE = { verdict: "disagree", concerns: ["the migration has no rollback"], missedOptions: ["ship behind a flag"], alternative: "B, because it can be undone" };
const AGREE = { verdict: "agree", concerns: [], missedOptions: [] };
const question = { question: "Which rollout?", recommendation: "A, because it is reversible", options: ["A", "B"] };

/** A main session on an Anthropic model whose UI records every select title and answers with `pick`. */
function session(pick = "A", options: SetupOptions = {}) {
	const titles: string[] = [];
	const t = setup(ALL_MODELS, OK, {
		model: ANTHROPIC,
		ui: {
			select: async (title: string) => {
				titles.push(title);
				return pick;
			},
		},
		...options,
	});
	return { ...t, titles };
}

/** Spawns the rubber duck in the background and finishes it with `result`. Returns its id and the message that reported it. */
async function duck(t: ReturnType<typeof session>, result: unknown = DISAGREE): Promise<{ id: string; message: string }> {
	const started = await t.tool("task", { role: "rubber-duck", description: "duck the rollout", prompt: "Decision: which rollout. Recommendation: A." });
	const id = /rubber duck (a\d+)/.exec(started)?.[1];
	assert.ok(id, started);
	const message = t.nextMessage();
	t.manager.finish(id, result);
	return { id, message: await message };
}

test("duckRoleFor picks the other family", () => {
	const roles = loadRoles([pkgDir]);
	const forAnthropic = duckRoleFor(DEFAULT_WORKFLOW, "anthropic", roles, false);
	assert.ok("role" in forAnthropic);
	assert.equal(forAnthropic.role.name, "rubber-duck-openai");
	const forOpenai = duckRoleFor(DEFAULT_WORKFLOW, "openai", roles, false);
	assert.ok("role" in forOpenai);
	assert.equal(forOpenai.role.name, "rubber-duck-anthropic");
	const unmapped = duckRoleFor(DEFAULT_WORKFLOW, "google", roles, false);
	assert.ok("error" in unmapped);
	assert.match(unmapped.error, /google/);
	assert.match(unmapped.error, /rubberDuck/);
	const missing = duckRoleFor({ ...DEFAULT_WORKFLOW, rubberDuck: { anthropic: "no-such-duck" } }, "anthropic", roles, false);
	assert.ok("error" in missing);
	assert.match(missing.error, /no-such-duck/);
});

test("same family is refused", () => {
	const roles = loadRoles([pkgDir]);
	const config = { ...DEFAULT_WORKFLOW, rubberDuck: { anthropic: "rubber-duck-anthropic" } };
	const picked = duckRoleFor(config, "anthropic", roles, false);
	assert.ok("error" in picked);
	assert.match(picked.error, /rubber-duck-anthropic/);
	assert.match(picked.error, /anthropic\/claude-opus-5/);
	assert.match(picked.error, /rubberDuck/);
	// A pinned test model runs every role on one model, so the family check is skipped.
	assert.ok("role" in duckRoleFor(config, "anthropic", roles, true));
});

test("formatSecondOpinion names the model, the verdict, the alternative, concerns and missed options", () => {
	assert.equal(
		formatSecondOpinion("openai/gpt-6-sol", DISAGREE as never),
		"Second opinion (gpt-6-sol): disagrees. It would pick: B, because it can be undone. Concerns: the migration has no rollback. Missed options: ship behind a flag.",
	);
	assert.equal(formatSecondOpinion("gpt-6-sol", AGREE as never), "Second opinion (gpt-6-sol): agrees.");
	assert.equal(
		formatSecondOpinion("anthropic/claude-haiku-4-5", { verdict: "unsure", concerns: ["a.", "b"], missedOptions: [] }, true),
		"Second opinion (claude-haiku-4-5) (same family: model pinned): unsure. Concerns: a; b.",
	);
});

test("ask_user refused without a duck run", async () => {
	const t = session();
	await t.start();
	for (const duck_run of [undefined, "a9"]) {
		const text = await t.tool("ask_user", { questions: [question], duck_run });
		assert.match(text, /refused/);
		assert.match(text, /role "rubber-duck"/);
		assert.match(text, /duck_run/);
	}
	assert.deepEqual(t.titles, [], "the user saw nothing");
});

test("the rubber duck runs read-only in the main checkout, on the other family, with no epic", async () => {
	const t = session();
	await t.start();
	const started = await t.tool("task", { role: "rubber-duck", description: "duck the rollout", prompt: "Decision: which rollout." });
	assert.match(started, /Started rubber duck a1 as rubber-duck-openai/);
	const options = t.manager.started[0];
	assert.equal(options.model, "openai/gpt-6-sol");
	assert.equal(options.thinking, "medium");
	assert.equal(options.readonly, true);
	assert.equal(options.cwd, dirs.repo);
	assert.equal(options.worktree, undefined);
	assert.deepEqual(options.env, { PSTACK_ROLE: "rubber-duck-openai", PSTACK_STAGE: "duck", PSTACK_STORY: "" });
	assert.match(options.agentPrompt ?? "", /# Rubber Duck/);
	assert.ok(!existsSync(join(dirs.repo, ".pi", "pstack", "epics")), "no epic was touched");

	assert.match(await t.tool("ask_user", { questions: [question], duck_run: "a1" }), /still running/);
	const message = t.nextMessage();
	t.manager.finish("a1", { verdict: "maybe" });
	assert.match(await message, /no valid submit_result/);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: "a1" }), /valid submit_result/);
	assert.deepEqual(t.titles, []);

	const refused = await t.tool("task", { role: "rubber-duck", story: "s1", model: "opus", description: "d", prompt: "p" });
	assert.match(refused, /story, model/);
	assert.equal(t.manager.started.length, 1);
});

test("the duck spawn is refused when the session's provider is unknown", async () => {
	const t = session("A", { model: undefined });
	await t.start();
	const text = await t.tool("task", { role: "rubber-duck", description: "duck", prompt: "p" });
	assert.match(text, /provider/);
	assert.equal(t.manager.started.length, 0);
});

test("ask_user refused with a duck run older than the previous ask", async () => {
	const t = session();
	await t.start();
	const { id } = await duck(t);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: id }), /A: A/);
	const again = await t.tool("ask_user", { questions: [question], duck_run: id });
	assert.match(again, /refused/);
	assert.match(again, /before the previous ask_user/);
	assert.equal(t.titles.length, 1);
	const fresh = await duck(t);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: fresh.id }), /A: A/);
});

test("ask_user needs a recommendation for each question", async () => {
	const t = session();
	await t.start();
	const { id } = await duck(t);
	const text = await t.tool("ask_user", { questions: [question, { question: "And the name?", recommendation: " " }], duck_run: id });
	assert.match(text, /And the name\?/);
	assert.match(text, /recommendation/);
	assert.deepEqual(t.titles, []);
});

test("ask_user shows recommendation and second opinion", async () => {
	const t = session();
	await t.start();
	const { id, message } = await duck(t);
	assert.match(message, /Second opinion \(gpt-6-sol\): disagrees/);
	assert.match(message, new RegExp(`duck_run "${id}"`));
	const text = await t.tool("ask_user", { questions: [question], duck_run: id });
	assert.equal(t.titles.length, 1);
	const [shown, recommended, opinion] = t.titles[0].split("\n");
	assert.equal(shown, "Which rollout?");
	assert.equal(recommended, "Recommended: A, because it is reversible");
	assert.match(opinion, /^Second opinion \(gpt-6-sol\): disagrees\. It would pick: B, because it can be undone\./);
	assert.match(text, /Q: Which rollout\?\nA: A/);
});

test("without a UI, ask_user still needs the duck and returns the second opinion", async () => {
	const t = session("A", { hasUI: false });
	await t.start();
	assert.match(await t.tool("ask_user", { questions: [question] }), /refused/);
	const waiting = t.tool("task", { role: "rubber-duck", description: "duck", prompt: "p" });
	await new Promise((resolve) => setImmediate(resolve));
	t.manager.finish("a1", DISAGREE);
	assert.match(await waiting, /Second opinion \(gpt-6-sol\): disagrees/);
	const text = await t.tool("ask_user", { questions: [question], duck_run: "a1" });
	assert.match(text, /No interactive UI/);
	assert.match(text, /Recommended: A, because it is reversible/);
	assert.match(text, /Second opinion \(gpt-6-sol\): disagrees/);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: "a1" }), /before the previous ask_user/);
});

test("a pinned model may share the family, and the second opinion says so", async () => {
	process.env.PSTACK_SUBAGENT_MODEL = "anthropic/claude-haiku-4-5:off";
	try {
		const t = session();
		await t.start();
		const { id } = await duck(t, AGREE);
		assert.equal(t.manager.started[0].model, "anthropic/claude-haiku-4-5");
		await t.tool("ask_user", { questions: [question], duck_run: id });
		assert.match(t.titles[0], /Second opinion \(claude-haiku-4-5\) \(same family: model pinned\): agrees\./);
	} finally {
		delete process.env.PSTACK_SUBAGENT_MODEL;
	}
});

test("a duck run and the last ask survive a session replacement", async () => {
	const first = session();
	await first.start();
	const started = await first.tool("task", { role: "rubber-duck", description: "duck", prompt: "p" });
	assert.match(started, /a1/);
	await first.emit("session_shutdown", { reason: "new" }, first.ctx);

	const second = session("A", { manager: new FakeManager() });
	await second.start();
	const message = second.nextMessage();
	first.manager.finish("a1", DISAGREE);
	assert.match(await message, /Second opinion/);
	assert.match(await second.tool("ask_user", { questions: [question], duck_run: "a1" }), /A: A/);
	await second.emit("session_shutdown", { reason: "new" }, second.ctx);

	const third = session("A", { manager: new FakeManager() });
	await third.start();
	assert.match(await third.tool("ask_user", { questions: [question], duck_run: "a1" }), /before the previous ask_user/);
});

test("picking Approve in ask_user approves the plan awaiting approval", async () => {
	const state = saveSmall({ stage: "tests" }, { phase: "awaiting-approval", approved: false });
	const t = session("Approve");
	await t.start();
	const { id } = await duck(t, AGREE);
	const plan = { question: "Start the plan?", recommendation: "Approve: the plan review passed", options: ["Approve", "Change", "Re-plan"] };
	const text = await t.tool("ask_user", { questions: [plan], duck_run: id });
	assert.match(text, /approved/);
	assert.equal(readState(state.slug).approved, true);
	assert.equal(readState(state.slug).phase, "running");
});

test("a duck subagent submits a duck result", () => {
	process.env.PSTACK_STAGE = "duck";
	try {
		const { tools } = setup();
		const properties = tools.get("submit_result").parameters.properties;
		assert.ok(properties.verdict && properties.concerns && properties.missedOptions && properties.alternative);
	} finally {
		delete process.env.PSTACK_STAGE;
	}
});
