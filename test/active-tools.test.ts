// Which tools a restricted session has on: the main session in orchestrator mode, and a read-only helper without a persona.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { ALL_MODELS, dirs, type FakePi, freshDirs, removeDirs, requestTools, setup, webLoaderOnly } from "./wiring-helpers.ts";

const HELPER_ENV = { PSTACK_SUBAGENT_ID: "a1", PSTACK_DEPTH: "1", PSTACK_READONLY_HELPER: "1" };
const SEARCH = ["find", "grep", "ls"];
const MAIN = ["ask_user", "bash", "epic", "find", "grep", "ls", "notes", "read", "save_report", "task", "task_control", "todo"];

beforeEach(freshDirs);
afterEach(() => {
	for (const name of Object.keys(HELPER_ENV)) delete process.env[name];
});
after(removeDirs);

const allow = (...names: string[]): void => {
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), JSON.stringify({ orchestratorAllowTools: names }));
};

/** A session with pi-web-access loaded before or after pstack, or without it. */
function session(web?: "before" | "after") {
	const w = setup(ALL_MODELS, undefined, { before: web === "before" ? webLoaderOnly : undefined });
	if (web === "after") webLoaderOnly(w.pi as FakePi["pi"]);
	return w;
}

/** Three turns: what a handler changes in one turn is where the next one starts. */
async function turns(w: ReturnType<typeof session>): Promise<string[][]> {
	const seen: string[][] = [];
	for (let i = 0; i < 3; i++) seen.push(await requestTools(w, w.ctx));
	return seen;
}

test("orchestrator mode turns grep, find and ls on, and off takes them away again", async () => {
	const w = session();
	const own = [...w.active()].sort();
	assert.ok(!own.includes("grep"), "Pi starts without them");
	await w.start();
	assert.deepEqual([...w.active()].sort(), MAIN);
	await w.command("orchestrator", "off");
	assert.deepEqual([...w.active()].sort(), own);
	assert.deepEqual(await requestTools(w, w.ctx), own, "a turn with the mode off changes nothing");
});

test("a search tool the user had on stays on after /orchestrator off", async () => {
	const w = session();
	(w.pi as { setActiveTools(names: string[]): void }).setActiveTools([...w.active(), "grep"]);
	const own = [...w.active()].sort();
	await w.start();
	await turns(w);
	await w.command("orchestrator", "off");
	assert.deepEqual([...w.active()].sort(), own);
});

for (const web of ["before", "after"] as const) {
	test(`orchestrator mode shows no web tool it blocks, with pi-web-access loaded ${web} pstack`, async () => {
		const w = session(web);
		await w.start();
		assert.deepEqual(await turns(w), [MAIN, MAIN, MAIN]);
		await w.command("orchestrator", "off");
		const back = await requestTools(w, w.ctx);
		for (const name of ["edit", "write", "web_enable"]) assert.ok(back.includes(name), name);
		for (const name of SEARCH) assert.ok(!back.includes(name), name);
		await w.command("orchestrator", "on");
		assert.deepEqual(await turns(w), [MAIN, MAIN, MAIN], "from the first turn after it is on again");
	});

	test(`a helper without a persona has the search tools and no blocked web tool, with pi-web-access loaded ${web} pstack`, async () => {
		Object.assign(process.env, HELPER_ENV);
		const w = session(web);
		await w.start();
		const seen = await turns(w);
		for (const tools of seen) assert.deepEqual(tools, seen[0]);
		for (const name of [...SEARCH, "read", "bash", "report_step"]) assert.ok(seen[0].includes(name), name);
		for (const name of ["edit", "write", "web_search", "web_enable"]) assert.ok(!seen[0].includes(name), name);
	});

	test(`a web tool in orchestratorAllowTools is on, with pi-web-access loaded ${web} pstack`, async () => {
		allow("web_search");
		const w = session(web);
		await w.start();
		const all = [...MAIN, "web_search"].sort();
		assert.deepEqual(await turns(w), [all, all, all]);
	});
}
