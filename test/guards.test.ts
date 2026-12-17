// The loop reminder, the pointer to a long report and the limits on one subagent.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { limitReached, limitsFromEnv, RepeatCalls } from "../extensions/pstack/guards.ts";
import { DEFAULT_WORKFLOW, parseWorkflow } from "../extensions/pstack/workflow.ts";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";
import { dirs, freshDirs, removeDirs, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

// ---- the loop reminder ----

/** Which of `n` identical calls draw a reminder. */
const reminded = (calls: RepeatCalls, n: number, input: unknown = { path: "a.ts" }) =>
	Array.from({ length: n }, (_, i) => (calls.note("read", input) ? i + 1 : 0)).filter(Boolean);

test("the 3rd, 5th and 8th identical call in a row draw a reminder, and no other", () => {
	assert.deepEqual(reminded(new RepeatCalls(), 12), [3, 5, 8]);
});

test("another call or other arguments start the count again", () => {
	const calls = new RepeatCalls();
	for (let i = 0; i < 4; i++) {
		assert.equal(calls.note("read", { path: "a.ts" }), undefined);
		assert.equal(calls.note("read", { path: "a.ts", offset: 5 }), undefined);
		assert.equal(calls.note("grep", { path: "a.ts" }), undefined);
	}
});

test("the order of the arguments does not matter, also inside them", () => {
	const calls = new RepeatCalls();
	calls.note("x", { a: 1, b: { c: [1, 2], d: 2 } });
	calls.note("x", { b: { d: 2, c: [1, 2] }, a: 1 });
	assert.match(calls.note("x", { a: 1, b: { c: [1, 2], d: 2 } }) ?? "", /3 times in a row/);
	assert.equal(calls.note("x", { a: 1, b: { c: [2, 1], d: 2 } }), undefined, "the order of a list does");
});

test("todo and report_step between the calls do not hide a loop, and draw no reminder", () => {
	const calls = new RepeatCalls();
	calls.note("read", { path: "a.ts" });
	for (let i = 0; i < 9; i++) assert.equal(calls.note("report_step", { step: "Read" }), undefined);
	calls.note("read", { path: "a.ts" });
	calls.note("todo", { items: [] });
	calls.note("notes", { goal: "G" });
	assert.ok(calls.note("read", { path: "a.ts" }));
});

const callEvent = (id: string, over: object = {}) => ({ type: "tool_call", toolName: "read", toolCallId: id, input: { path: "README.md" }, ...over });
const resultEvent = (id: string, over: object = {}) => ({
	type: "tool_result", toolName: "read", toolCallId: id, input: { path: "README.md" }, content: [{ type: "text", text: "the file" }], isError: false, ...over,
});

test("the reminder comes after the repeated call's own result, which stays whole", async () => {
	const w = setup();
	await w.start();
	const results: unknown[] = [];
	for (const id of ["c1", "c2", "c3", "c4"]) {
		assert.equal(await w.emit("tool_call", callEvent(id), w.ctx), undefined, "the call is never blocked");
		results.push(await w.emit("tool_result", resultEvent(id, { structuredContent: { n: 1 } }), w.ctx));
	}
	assert.deepEqual([results[0], results[1], results[3]], [undefined, undefined, undefined]);
	const third = results[2] as { content: { type: string; text: string }[]; structuredContent: unknown };
	assert.deepEqual(third.content[0], { type: "text", text: "the file" });
	assert.match(third.content[1].text, /^pstack: .*3 times in a row/);
	assert.equal(third.content.length, 2);
	assert.deepEqual(third.structuredContent, { n: 1 }, "Pi drops it when a handler gives only content");
});

test("a refused call that is repeated gets the reminder in the refusal", async () => {
	const w = setup();
	await w.start();
	const merge = (id: string) => w.emit("tool_call", callEvent(id, { toolName: "bash", input: { command: "gh pr merge 5" } }), w.ctx) as Promise<{ block: boolean; reason: string }>;
	const [first, , third] = [await merge("c1"), await merge("c2"), await merge("c3")];
	assert.ok(first.block && third.block);
	assert.doesNotMatch(first.reason, /in a row/);
	assert.equal(third.reason.startsWith(first.reason), true);
	assert.match(third.reason, /3 times in a row/);
});

test("a new prompt starts the count again, and calls made inside another tool do not count", async () => {
	const w = setup();
	await w.start();
	const call = async (id: string, over: object = {}) => {
		await w.emit("tool_call", callEvent(id, over), w.ctx);
		return w.emit("tool_result", resultEvent(id, over), w.ctx);
	};
	await call("c1");
	await call("c2");
	await w.emit("before_agent_start", { systemPromptOptions: { sections: {}, selectedTools: [] } }, w.ctx);
	assert.equal(await call("c3"), undefined);
	for (const n of [1, 2, 3]) assert.equal(await call(`c9/${n}`, { parentToolCallId: "c9" }), undefined);
	assert.equal(await call("c4"), undefined);
	assert.ok(await call("c5"), "the nested calls neither counted nor reset it");
});

test("a subagent gets the reminder too", async () => {
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_SUBAGENT_LABEL: "l", PSTACK_DEPTH: "1" });
	try {
		const w = setup();
		await w.start();
		let last: unknown;
		for (const id of ["c1", "c2", "c3"]) {
			await w.emit("tool_call", callEvent(id), w.ctx);
			last = await w.emit("tool_result", resultEvent(id), w.ctx);
		}
		assert.ok(last);
	} finally {
		delete process.env.PSTACK_SUBAGENT_LABEL;
	}
});

// ---- the pointer to a long report ----

const LONG = `${"x".repeat(60_000)} the end`;
const keptFile = () => join(dirs.repo, ".pi", "pstack", "reports", "a1.md");

/** The message of a finished background task whose report is `output`. */
async function messageOf(output: string, prepare?: () => void) {
	const w = setup();
	await w.start();
	prepare?.();
	await w.tool("task", { description: "long one", prompt: "p", run_in_background: true });
	const message = w.nextMessage();
	const run = w.manager.runs[0];
	w.manager.finish("a1", undefined);
	run.output = output;
	return { w, text: await message };
}

test("a report over the cap is cut, and the message names the file that has all of it", async () => {
	const { text } = await messageOf(LONG);
	assert.ok(text.length < 52_000);
	assert.doesNotMatch(text, /the end/);
	assert.ok(text.includes(keptFile()), text.slice(-400));
	assert.match(text, /first 49,152 of 60,008 characters/);
	assert.equal(readFileSync(keptFile(), "utf8"), LONG);
});

test("a report under the cap is shown whole and saved nowhere", async () => {
	const { text } = await messageOf("short");
	assert.match(text, /Report:\nshort/);
	assert.equal(existsSync(keptFile()), false);
});

test("a later report of the same run gets a file of its own, so an earlier message's path stays right", async () => {
	const { text } = await messageOf(LONG, () => {
		mkdirSync(join(dirs.repo, ".pi", "pstack", "reports"), { recursive: true });
		writeFileSync(keptFile(), "older");
	});
	const second = keptFile().replace("a1.md", "a1-2.md");
	assert.ok(text.includes(second), text.slice(-400));
	assert.equal(readFileSync(second, "utf8"), LONG);
	assert.equal(readFileSync(keptFile(), "utf8"), "older");
});

test("when the file cannot be written the report is still shown, cut, with the reason", async () => {
	const { text } = await messageOf(LONG, () => {
		mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
		writeFileSync(join(dirs.repo, ".pi", "pstack", "reports"), "a file in the folder's place");
	});
	assert.match(text, /^Subagent a1 "long one"/);
	assert.match(text, /first 49,152 of 60,008 characters\. The rest could not be saved: /);
});

// ---- the limits on one subagent ----

test("the default limits are 300 turns and $10, and a file may change one of them", () => {
	assert.deepEqual(DEFAULT_WORKFLOW.subagentLimits, { turns: 300, cost: 10 });
	assert.deepEqual(parseWorkflow('{"subagentLimits":{"cost":2.5}}', "t.json").subagentLimits, { turns: 300, cost: 2.5 });
	for (const bad of ['{"turns":-1}', '{"turns":1.5}', '{"cost":-1}', '{"cost":"10"}', '{"minutes":5}']) {
		assert.throws(() => parseWorkflow(`{"subagentLimits":${bad}}`, "t.json"), /subagentLimits/, bad);
	}
});

test("a limit is reached at its value, and 0 means none", () => {
	const run = { turns: 10, cost: 1 };
	assert.equal(limitReached(run, { turns: 11, cost: 1.01 }), undefined);
	assert.match(limitReached(run, { turns: 10, cost: 0 }) ?? "", /limit of 10 turns/);
	assert.match(limitReached(run, { turns: 0, cost: 1 }) ?? "", /limit of \$1\.00/);
	assert.equal(limitReached({ turns: 1e6, cost: 1e6 }, { turns: 0, cost: 0 }), undefined);
});

test("a subagent reads the limits it passes on from its environment, and the defaults without them", () => {
	assert.deepEqual(limitsFromEnv({ PSTACK_MAX_TURNS: "7", PSTACK_MAX_COST: "0" }), { turns: 7, cost: 0 });
	assert.deepEqual(limitsFromEnv({}), DEFAULT_WORKFLOW.subagentLimits);
	assert.deepEqual(limitsFromEnv({ PSTACK_MAX_TURNS: "x", PSTACK_MAX_COST: "-1" }), DEFAULT_WORKFLOW.subagentLimits);
});

test("a task stopped at a limit says how to go on, and another failure does not", async () => {
	for (const limited of [true, false]) {
		freshDirs();
		const w = setup();
		await w.start();
		await w.tool("task", { description: "t", prompt: "p" });
		const message = w.nextMessage();
		const run = w.manager.runs[0];
		w.manager.finish("a1", undefined);
		Object.assign(run, { status: "failed", endReason: "failed", error: "Stopped at its limit of 300 turns.", limited });
		const text = await message;
		assert.match(text, /Error: Stopped at its limit of 300 turns\./);
		if (limited) assert.match(text, /pstack: .*followUp "a1"/);
		else assert.doesNotMatch(text, /followUp/);
	}
});

test("outside git, where no conversation is saved, a task stopped at a limit is not said to take a follow-up", async () => {
	freshDirs();
	rmSync(join(dirs.repo, ".git"), { recursive: true });
	const w = setup();
	await w.start();
	await w.tool("task", { description: "t", prompt: "p" });
	const message = w.nextMessage();
	w.manager.finish("a1", undefined);
	Object.assign(w.manager.runs[0], { status: "failed", endReason: "failed", error: "Stopped at its limit of 300 turns.", limited: true });
	const text = await message;
	assert.doesNotMatch(text, /followUp|is saved/);
	assert.match(text, /pstack: .*start a new task/);
});

test("a reminder joins a result that has no content", async () => {
	const w = setup();
	await w.start();
	let last: unknown;
	for (const id of ["c1", "c2", "c3"]) {
		await w.emit("tool_call", { toolName: "read", toolCallId: id, input: { path: "a" } }, w.ctx);
		last = await w.emit("tool_result", { toolName: "read", toolCallId: id, input: { path: "a" }, content: undefined }, w.ctx);
	}
	assert.match((last as { content: { text: string }[] }).content[0].text, /3 times in a row/);
});

/** Starts a task with the real manager, in a sandbox that starts nothing. Returns the limits in the task's environment. */
async function launchedWith(): Promise<() => Promise<(string | undefined)[]>> {
	const seen: NodeJS.ProcessEnv[] = [];
	const sandbox = new PlainSandbox({} as never);
	sandbox.launchPi = async (_id, _files, _cwd, env) => {
		seen.push(env);
		throw new Error("not started");
	};
	const w = setup(undefined, undefined, { deps: { manager: undefined, sandbox, chooseSandbox: async () => ({ sandbox, status: "test" }) } });
	await w.start();
	return async () => {
		assert.match(await w.tool("task", { description: "t", prompt: "p", run_in_background: false }), /not started/);
		const env = seen.at(-1) as NodeJS.ProcessEnv;
		return [env.PSTACK_MAX_TURNS, env.PSTACK_MAX_COST];
	};
}

test("a task gets the limits workflow.json has when it starts, and the last good ones while the file is broken", async () => {
	const task = await launchedWith();
	assert.deepEqual(await task(), ["300", "10"]);
	const file = join(dirs.repo, ".pi", "pstack", "workflow.json");
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(file, '{"subagentLimits":{"turns":7}}');
	assert.deepEqual(await task(), ["7", "10"]);
	writeFileSync(file, "{");
	assert.deepEqual(await task(), ["7", "10"]);
});

test("a subagent's own helpers get the limits it was given", async () => {
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_SUBAGENT_LABEL: "l", PSTACK_DEPTH: "1", PSTACK_MAX_TURNS: "7", PSTACK_MAX_COST: "0.5" });
	try {
		assert.deepEqual(await (await launchedWith())(), ["7", "0.5"]);
	} finally {
		for (const name of ["PSTACK_SUBAGENT_LABEL", "PSTACK_MAX_TURNS", "PSTACK_MAX_COST"]) delete process.env[name];
	}
});

test("a subagent's helper with a long report leaves it in a temp folder, not in the checkout", async () => {
	Object.assign(process.env, { PSTACK_SUBAGENT_ID: "a1", PSTACK_SUBAGENT_LABEL: "l", PSTACK_DEPTH: "1" });
	try {
		const w = setup();
		await w.start();
		const answer = w.tool("task", { description: "t", prompt: "p" });
		while (w.manager.runs.length === 0) await new Promise((resolve) => setImmediate(resolve));
		w.manager.runs[0].output = LONG;
		const finish = w.manager.runs[0].id;
		w.manager.finish(finish, undefined);
		w.manager.runs[0].output = LONG;
		const file = /The whole report is in (.+?\.md);/.exec(await answer)?.[1] ?? "";
		assert.equal(readFileSync(file, "utf8"), LONG);
		assert.equal(existsSync(join(dirs.repo, ".pi")), false);
		rmSync(dirname(file), { recursive: true });
	} finally {
		delete process.env.PSTACK_SUBAGENT_LABEL;
	}
});
