// The time left from end to end: what subagents are told, what is kept, and what the dashboard is given.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { SubagentManager } from "../extensions/pstack/runner.ts";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";
import { cores } from "../extensions/pstack/core.ts";
import { dirs, freshDirs, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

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
	run.turnMs = [15_000, 15_000, 15_000, 15_000];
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

/** What the side panel and the tab bar draw, 200 columns wide. */
async function drawn(prepare: (w: ReturnType<typeof setup>) => Promise<unknown>) {
	const parts: { render(width: number): string[] }[] = [];
	const tui = { showOverlay: (part: never) => (parts.push(part), { hide: () => {} }), requestRender: () => {}, terminal: { columns: 200, rows: 40 } };
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text, inverse: (text: string) => text };
	const w = setup(undefined, undefined, { ui: { setWidget: (_: string, factory?: (tui: unknown, theme: unknown) => unknown) => void factory?.(tui, theme) } });
	await w.start();
	await prepare(w);
	w.manager.clearFinished();
	const text = () => parts.slice(0, 2).map((part) => part.render(200).join("\n")).join("\n");
	const shown = text();
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	return shown;
}

test("the dashboard is given the time left of a task and of the epic, by the kept history", async () => {
	mkdirSync(join(file(), ".."), { recursive: true });
	const rows = [...Array(3)].flatMap(() => [{ kind: "step:code", turns: 3, ms: 600_000 }, { kind: "own:explore", turns: 3, ms: 1_500_000 }]);
	writeFileSync(file(), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
	const task = await drawn(async (w) => {
		await w.tool("task", { description: "t", prompt: "p" });
		Object.assign(w.manager.runs[0], { agent: "explore", startedAt: Date.now() });
	});
	assert.match(task, /~25 min left/);
	freshDirs();
	mkdirSync(join(file(), ".."), { recursive: true });
	writeFileSync(file(), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
	saveSmall({ stage: "code" });
	assert.match(await drawn(async () => {}), /version-endpoint · wave 1\/1 · ~[\d.]+–[\d.]+ h left/);
});

test("a core kept from a pstack without the history gets one at the next session start", async () => {
	const first = setup();
	await first.start();
	const core = [...cores().values()].at(-1);
	assert.ok(core?.timings);
	delete core.timings;
	await setup(undefined, undefined, { manager: first.manager }).start();
	assert.ok(core.timings);
});

test("a continued run is marked, with its epic and turn limit", async () => {
	const seen = new SubagentManager(() => {}, undefined, { limits: () => ({ turns: 7, cost: 0 }) });
	const sandbox = new PlainSandbox({} as never);
	sandbox.launchPi = async () => {
		throw new Error("not started");
	};
	const options = { label: "l", agent: "general", prompt: "p", cwd: ".", readonly: true, background: true, depth: 0, sandbox, sessionFile: "s.jsonl", record: { kind: "role" as const, epic: "e" } };
	const whole = seen.start("a1", options);
	assert.deepEqual([whole.continued, whole.epic, whole.turnLimit], [undefined, "e", 7]);
	await whole.done;
	const rest = seen.start("a1", { ...options, continueNote: "go on" });
	assert.equal(rest.continued, true);
	await rest.done;
});
