// The time left from end to end: what subagents are told, what is kept, and what the dashboard is given.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { cores } from "../extensions/pstack/core.ts";
import { dirs, freshDirs, removeDirs, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const file = () => join(dirs.home, ".pi", "agent", "pstack", "timings.jsonl");

test("a subagent is asked for the turns its whole task still needs, and the main session is not", async () => {
	const prompt = async () => {
		const w = setup();
		await w.start();
		const event = { systemPromptOptions: { sections: {} as Record<string, string>, selectedTools: [] } };
		await w.emit("before_agent_start", event, w.ctx);
		return { text: event.systemPromptOptions.sections.pstack, tool: w.tools.get("report_step") };
	};
	const main = await prompt();
	assert.doesNotMatch(main.text, /turns_left_min/);
	assert.equal(main.tool, undefined);
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_SUBAGENT_LABEL: "l", PSTACK_DEPTH: "1" });
	try {
		const sub = await prompt();
		assert.match(sub.text, /turns_left_min and turns_left_max/);
		for (const name of ["turns_left_min", "turns_left_max", "estimate_note"]) assert.ok(name in sub.tool.parameters.properties, name);
		assert.ok(!sub.tool.parameters.required.includes("turns_left_min"), "an agent that leaves it out still reports its step");
	} finally {
		delete process.env.PSTACK_SUBAGENT_LABEL;
	}
});

test("a finished task is kept in the user's pstack folder, for every repository", async () => {
	const w = setup();
	await w.start();
	await w.tool("task", { description: "secret title", prompt: "secret prompt" });
	const run = w.manager.runs[0];
	run.startedAt = Date.now() - 60_000;
	run.turns = 4;
	const message = w.nextMessage();
	w.manager.clearFinished(); // Tells the listeners, as a real start does.
	w.manager.finish("a1", undefined);
	await message;
	const rows = readFileSync(file(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(rows.map((row) => [row.kind, row.turns]), [["own:general", 4]]);
	assert.doesNotMatch(readFileSync(file(), "utf8"), /secret/);
	assert.equal(existsSync(join(dirs.repo, ".pi", "pstack", "timings.jsonl")), false);
});

test("a new Pi starts from the kept history", async () => {
	mkdirSync(join(file(), ".."), { recursive: true });
	writeFileSync(file(), '{"kind":"step:code","turns":3,"ms":60000}\n');
	const w = setup();
	await w.start();
	assert.equal([...cores().values()].at(-1)?.timings?.step("code"), 60_000);
});
