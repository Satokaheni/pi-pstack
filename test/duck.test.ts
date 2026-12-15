import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path, { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cores } from "../extensions/pstack/core.ts";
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

/** A main session on an Anthropic model whose UI records every select title and answers with `pick` (a list is used up in order). */
function session(pick: string | string[] = "A", options: SetupOptions = {}) {
	const titles: string[] = [];
	const picks = Array.isArray(pick) ? [...pick] : undefined;
	const t = setup(ALL_MODELS, OK, {
		model: ANTHROPIC,
		ui: {
			select: async (title: string) => {
				titles.push(title);
				return picks ? picks.shift() : pick;
			},
		},
		...options,
	});
	return { ...t, titles };
}

/** Spawns the rubber duck in the background and finishes it with `result`. Returns its id and the message that reported it. */
async function duck(t: ReturnType<typeof session>, result: unknown = DISAGREE): Promise<{ id: string; message: string; started: string }> {
	const started = await t.tool("task", { role: "rubber-duck", description: "duck the rollout", prompt: "Decision: which rollout. Recommendation: A." });
	const id = /rubber duck (a\d+)/.exec(started)?.[1];
	assert.ok(id, started);
	const message = t.nextMessage();
	t.manager.finish(id, result);
	return { id, message: await message, started };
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
	assert.deepEqual(options.env, { PSTACK_ROLE: "rubber-duck-openai", PSTACK_STAGE: "duck", PSTACK_STORY: "", PSTACK_READONLY_HELPER: "1" });
	assert.match(options.agentPrompt ?? "", /# Rubber Duck/);
	assert.ok(!existsSync(join(dirs.repo, ".pi", "pstack", "epics")), "no epic was touched");
	assert.equal(options.sessionFile, join(dirs.repo, ".pi", "pstack", "sessions", "a1.jsonl"));
	assert.deepEqual(options.record, { kind: "duck", epic: undefined });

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
	const older = await duck(t);
	const { id } = await duck(t);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: id }), /A: A/);
	const stale = await t.tool("ask_user", { questions: [question], duck_run: older.id });
	assert.match(stale, /refused/);
	assert.match(stale, /before the previous ask_user/);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: id }), /already backed an ask_user/);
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
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: "a1" }), /already backed an ask_user/);
});

test("a pinned model may share the family, and the second opinion says so", async () => {
	process.env.PSTACK_SUBAGENT_MODEL = "anthropic/claude-haiku-4-5:off";
	try {
		const t = session();
		await t.start();
		const { id, started } = await duck(t, AGREE);
		assert.equal(t.manager.started[0].model, "anthropic/claude-haiku-4-5");
		assert.doesNotMatch(started, /another family/);
		assert.match(started, /pinned by PSTACK_SUBAGENT_MODEL/);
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
	assert.match(await third.tool("ask_user", { questions: [question], duck_run: "a1" }), /already backed an ask_user/);
});

const PLAN = ["Approve", "Change", "Re-plan"];

test("picking Approve on the plan question approves the plan, and the question says what it starts", async () => {
	const state = saveSmall({ stage: "tests" }, { phase: "awaiting-approval", approved: false });
	const t = session("Approve");
	await t.start();
	const { id } = await duck(t, AGREE);
	const plan = { question: "Start the plan?", recommendation: "Approve: the plan review passed", options: PLAN };
	const text = await t.tool("ask_user", { questions: [plan], duck_run: id });
	assert.equal(t.titles[0].split("\n").at(-1), `Approve starts epic "${state.slug}" (1 stories).`);
	assert.match(text, /approved/);
	assert.equal(readState(state.slug).approved, true);
	assert.equal(readState(state.slug).phase, "running");
});

test("Approve elsewhere, in a multi-select, or Change approves nothing", async () => {
	const state = saveSmall({ stage: "tests" }, { phase: "awaiting-approval", approved: false });
	const cases: [string[], Record<string, unknown>][] = [
		[["Approve"], { options: ["Approve", "Wait"] }],
		[["Approve"], { options: ["Approve", "Re-plan", "Change"] }],
		[["Approve", "Done"], { options: PLAN, allow_multiple: true }],
		[["Change"], { options: PLAN }],
	];
	const t = session(cases.flatMap(([picks]) => picks));
	await t.start();
	for (const [, shape] of cases) {
		const { id } = await duck(t, AGREE);
		const seen = t.titles.length;
		const text = await t.tool("ask_user", { questions: [{ question: "Go?", recommendation: "Approve", ...shape }], duck_run: id });
		assert.doesNotMatch(text, /approved/, JSON.stringify(shape));
		const plan = shape.options === PLAN && !shape.allow_multiple;
		assert.equal(/Approve starts/.test(t.titles[seen]), plan, JSON.stringify(shape));
		assert.equal(readState(state.slug).approved, false, JSON.stringify(shape));
	}
});

test("parallel ask_user calls cannot share one duck, and ask_user runs sequentially", async () => {
	const t = session();
	await t.start();
	assert.equal(t.tools.get("ask_user").executionMode, "sequential");
	const { id } = await duck(t, AGREE);
	const results = await Promise.all([t.tool("ask_user", { questions: [question], duck_run: id }), t.tool("ask_user", { questions: [question], duck_run: id })]);
	assert.equal(results.filter((r) => /A: A/.test(r)).length, 1, results.join(" | "));
	assert.match(results.find((r) => !/A: A/.test(r)) ?? "", /already backed an ask_user/);
	assert.equal(t.titles.length, 1);
});

test("a newer finished duck supersedes an older unused one", async () => {
	const t = session();
	await t.start();
	const older = await duck(t);
	const newer = await duck(t, AGREE);
	const text = await t.tool("ask_user", { questions: [question], duck_run: older.id });
	assert.match(text, new RegExp(`duck_run "${newer.id}"`));
	assert.equal(t.titles.length, 0);
	assert.match(await t.tool("ask_user", { questions: [question], duck_run: newer.id }), /A: A/);
});

test("ask_user refuses a duck of the session's family after a model switch", async () => {
	const t = session();
	await t.start();
	const { id } = await duck(t);
	t.ctx.model = { provider: "openai", id: "gpt-6-sol" };
	const text = await t.tool("ask_user", { questions: [question], duck_run: id });
	assert.match(text, /same family/);
	assert.match(text, /openai/);
	assert.equal(t.titles.length, 0);
});

test("the duck subagent is a read-only helper that keeps submit_result", async () => {
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_STAGE: "duck", PSTACK_READONLY_HELPER: "1", PSTACK_DEPTH: "1" });
	try {
		const t = setup();
		await t.start();
		assert.ok(t.active().includes("submit_result"));
		assert.ok(!t.active().includes("edit") && !t.active().includes("write"));
		const call = (toolName: string, input: Record<string, unknown>) => t.emit("tool_call", { type: "tool_call", toolName, toolCallId: "c", input }, t.ctx);
		assert.equal(await call("submit_result", AGREE), undefined);
		assert.deepEqual(((await call("bash", { command: "echo x > f" })) as { block: boolean }).block, true);
	} finally {
		for (const name of ["PSTACK_SUBAGENT_ID", "PSTACK_STAGE", "PSTACK_READONLY_HELPER", "PSTACK_DEPTH"]) delete process.env[name];
	}
});

test("a core from an older pstack gets its rubber ducks on adoption", async () => {
	const first = session();
	await first.start();
	const core = [...cores().values()].at(-1) as { ducks?: unknown };
	delete core.ducks;
	await first.emit("session_shutdown", { reason: "new" }, first.ctx);
	const second = session("A", { manager: new FakeManager() });
	await second.start();
	assert.match(await second.tool("task", { role: "rubber-duck", description: "duck", prompt: "p" }), /Started rubber duck/);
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

// ---- curator edits (I5) ----

const userRole = (name: string) => join(dirs.home, ".pi", "agent", "pstack", "agents", `${name}.md`);
const packaged = (name: string) => readFileSync(join(pkgDir, "agents", `${name}.md`), "utf8");

/** Runs the curator on an epic at curate, in auto mode, with these edits. Returns the message about them. */
async function curate(t: ReturnType<typeof session>, edits: { role: string; content: string }[]): Promise<string> {
	saveSmall({ stage: "done", prUrl: "https://github.com/o/r/pull/9" }, { phase: "curate" });
	await t.start();
	await t.command("auto", "on");
	assert.match(await t.tool("task", { role: "curator", description: "curate", prompt: "p" }), /Started/);
	const id = t.manager.started.length;
	const message = t.nextMessage();
	t.manager.finish(`a${id}`, { edits });
	return message;
}

test("a curator edit to the instructions applies in auto mode; one that does not parse, or renames the role, is refused", async () => {
	const t = session();
	const sharper = `${packaged("code-writer")}\n- Commit before you report.\n`;
	const text = await curate(t, [
		{ role: "code-writer", content: sharper },
		{ role: "test-writer", content: "# Test Writer\nNo frontmatter here." },
		{ role: "deslopper", content: packaged("deslopper").replace("model: anthropic/claude-sonnet-5", "model: sonnet") },
		{ role: "curator", content: packaged("curator").replace("name: curator", "name: other") },
	]);
	assert.equal(readFileSync(userRole("code-writer"), "utf8"), sharper);
	for (const name of ["test-writer", "deslopper", "curator"]) assert.ok(!existsSync(userRole(name)), name);
	assert.match(text, /test-writer: .*no frontmatter/);
	assert.match(text, /deslopper: .*provider\/model/);
	assert.match(text, /curator: .*renames/);
});

test("a curator edit that changes a role's settings waits for the user's Apply, after a rubber duck, even in auto mode", async () => {
	const t = session("Apply");
	const cheaper = packaged("code-reviewer").replace("model: openai/gpt-5.4-mini", "model: anthropic/claude-haiku-4-5").replace("readonly: true", "readonly: false");
	const text = await curate(t, [{ role: "code-reviewer", content: cheaper }]);
	assert.ok(!existsSync(userRole("code-reviewer")), "not applied without the user");
	assert.match(text, /changes model openai\/gpt-5\.4-mini → anthropic\/claude-haiku-4-5, readonly true → false/);
	assert.match(text, /ask_user/);
	assert.match(text, /Apply, Skip/);
	const { id } = await duck(t, AGREE);
	const question = { question: "Apply the curator's edit to code-reviewer?", recommendation: "Skip: it weakens the review", options: ["Apply", "Skip"] };
	const answer = await t.tool("ask_user", { questions: [question], duck_run: id });
	assert.match(t.titles[0], /changes model openai\/gpt-5\.4-mini/);
	assert.match(answer, /Applied the curator's edit/);
	assert.equal(readFileSync(userRole("code-reviewer"), "utf8"), cheaper);
});

test("a settings-changing curator edit with no UI is logged and skipped", async () => {
	const t = setup(ALL_MODELS, OK, { model: ANTHROPIC, hasUI: false });
	saveSmall({ stage: "done", prUrl: "https://github.com/o/r/pull/9" }, { phase: "curate" });
	await t.start();
	await t.command("auto", "on");
	const ran = t.tool("task", { role: "curator", description: "curate", prompt: "p" });
	for (let i = 0; i < 100 && t.manager.started.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
	const opus = packaged("code-writer").replace("model: anthropic/claude-haiku-4-5", "model: anthropic/claude-opus-5");
	t.manager.finish("a1", { edits: [{ role: "code-writer", content: opus }] });
	assert.match(await ran, /code-writer .*changes model .*not applied: no UI to ask the user/);
	assert.ok(!existsSync(userRole("code-writer")));
});
