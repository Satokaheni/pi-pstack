import assert from "node:assert/strict";
import { test } from "node:test";
import { RunEvents, type SubagentRun } from "../extensions/pstack/runner.ts";

const newRun = (): SubagentRun => ({
	id: "a1",
	label: "review",
	agent: "code-reviewer",
	cwd: ".",
	background: true,
	status: "running",
	startedAt: 0,
	cost: 0,
	turns: 0,
	output: "",
	stderr: "",
	done: Promise.resolve(undefined as never),
});

const line = (event: object) => JSON.stringify(event);
const start = (id: string, args: object) => line({ type: "tool_execution_start", toolName: "submit_result", toolCallId: id, args });
const end = (id: string, isError: boolean) => line({ type: "tool_execution_end", toolName: "submit_result", toolCallId: id, isError });

test("submit_result is kept only when Pi accepted the call", () => {
	const run = newRun();
	const events = new RunEvents(run, () => {}, () => {}, "review");
	events.handle(start("t1", { verdict: "maybe" }));
	events.handle(end("t1", true));
	assert.equal(run.result, undefined);
	events.handle(start("t2", { verdict: "pass", findings: [] }));
	assert.equal(run.result, undefined, "not before the call ends");
	events.handle(end("t2", false));
	assert.deepEqual(run.result, { verdict: "pass", findings: [] });
});

test("the last accepted submit_result wins", () => {
	const run = newRun();
	const events = new RunEvents(run, () => {}, () => {}, "review");
	events.handle(start("t1", { summary: "first" }));
	events.handle(end("t1", false));
	events.handle(start("t2", { summary: "second" }));
	events.handle(end("t2", false));
	assert.deepEqual(run.result, { summary: "second" });
});

test("report_step and assistant messages still update the run", () => {
	const run = newRun();
	const events = new RunEvents(run, () => {}, () => {}, "review");
	events.handle(line({ type: "tool_execution_start", toolName: "report_step", toolCallId: "s", args: { step: "Read the plan", index: 1, total: 3 } }));
	events.handle(line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" } }));
	events.handle("not json");
	assert.deepEqual(run.step, { text: "Read the plan", index: 1, total: 3, playbook: undefined });
	assert.equal(run.output, "Done.");
	assert.equal(run.turns, 1);
	assert.equal(events.stopReason, "stop");
});

test("a message that stopped at the output limit marks the run cut short, and a later one clears it", () => {
	const run = newRun();
	const events = new RunEvents(run, () => {}, () => {}, "review");
	const message = (stopReason: string) => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "t" }], stopReason } });
	events.handle(message("length"));
	assert.equal(run.cutShort, true);
	events.handle(message("stop"));
	assert.equal(run.cutShort, false);
});

test("report_step keeps what the agent says is left, counted from its turns so far", () => {
	const run = newRun();
	const events = new RunEvents(run, () => {}, () => {}, "fix");
	const turn = () => events.handle(line({ type: "message_end", message: { role: "assistant", content: [], stopReason: "toolUse" } }));
	const report = (args: object) => events.handle(line({ type: "tool_execution_start", toolName: "report_step", toolCallId: "s", args: { step: "Find the cause", ...args } }));
	const before = Date.now();
	turn();
	assert.ok((run.turnAt ?? 0) >= before);
	report({ turns_left_min: 10, turns_left_max: 20 });
	turn();
	report({});
	report({ turns_left_min: 30, turns_left_max: 40, estimate_note: "two modules" });
	assert.deepEqual(run.estimates?.map(({ at, ...rest }) => (assert.ok(at >= before), rest)), [{ turn: 1, min: 10, max: 20 }, { turn: 2, min: 30, max: 40, trend: "up", note: "two modules" }]);
	assert.equal(run.turnMs?.length, 2);
});
