// herdr shows a Pi pane as blocked while an extension holds a herdr:blocked event. pstack holds one for an open question
// box and one for what the epic waits on the user for.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { cores } from "../extensions/pstack/core.ts";
import { HERDR_BLOCKED, HerdrBlocked } from "../extensions/pstack/herdr.ts";
import { dirs, freshDirs, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
afterEach(() => {
	delete process.env.PSTACK_SUBAGENT_ID;
	delete process.env.PSTACK_IN_SANDBOX;
});
after(removeDirs);

type Sent = { event: string; data: unknown };

function holder() {
	const sent: Sent[] = [];
	return { sent, herdr: new HerdrBlocked((event, data) => sent.push({ event, data })) };
}

const up = (label: string): Sent => ({ event: HERDR_BLOCKED, data: { active: true, label } });
const down: Sent = { event: HERDR_BLOCKED, data: { active: false } };
const WAITING = "epic Version endpoint: waiting for /approve";

test("a question box emits active true when it opens and active false when it closes", () => {
	const { sent, herdr } = holder();
	herdr.prompt(true);
	assert.deepEqual(sent, [up("pstack: waiting for your answer")]);
	herdr.prompt(false);
	assert.deepEqual(sent, [up("pstack: waiting for your answer"), down]);
	// A close with no open box emits nothing, and does not leave the count below zero.
	herdr.prompt(false);
	herdr.prompt(true, "Pick a model");
	assert.deepEqual(sent.slice(2), [up("Pick a model")]);
	// Nested boxes each hold one.
	herdr.prompt(true);
	herdr.prompt(false);
	herdr.prompt(false);
	assert.deepEqual(sent.slice(3), [up("pstack: waiting for your answer"), down, down]);
});

test("waiting emits only when the label changes, releasing the old hold first", () => {
	const { sent, herdr } = holder();
	herdr.waiting(undefined);
	assert.deepEqual(sent, []);
	herdr.waiting("one");
	herdr.waiting("one");
	assert.deepEqual(sent, [up("one")]);
	herdr.waiting("two");
	assert.deepEqual(sent.slice(1), [down, up("two")]);
	herdr.waiting(undefined);
	herdr.waiting(undefined);
	assert.deepEqual(sent.slice(3), [down]);
});

test("replay re-emits the open prompt and the held label", () => {
	const { sent, herdr } = holder();
	herdr.replay();
	assert.deepEqual(sent, []);
	herdr.prompt(true, "Pick");
	herdr.prompt(true, "Sure?");
	herdr.waiting("epic x: waiting for /approve");
	sent.length = 0;
	herdr.replay();
	assert.deepEqual(sent, [up("Pick"), up("Sure?"), up("epic x: waiting for /approve")]);
	// Replay changes nothing that is held: a close still releases once.
	sent.length = 0;
	herdr.prompt(false);
	herdr.waiting(undefined);
	assert.deepEqual(sent, [down, down]);
});

test("a label with a newline or over 200 characters is cut to one line of 200", () => {
	const { sent, herdr } = holder();
	herdr.waiting("line one\nline two\r\n  three");
	herdr.prompt(true, `${"x".repeat(150)}\n${"y".repeat(150)}`);
	herdr.prompt(true, "   ");
	assert.deepEqual(sent[0], up("line one line two three"));
	const long = (sent[1].data as { label: string }).label;
	assert.equal(long.length, 200);
	assert.ok(!/[\r\n]/.test(long));
	assert.deepEqual(sent[2], up("pstack: waiting for your answer"));
});

/** Pi's session_start handlers have all run: the setImmediate after pstack's has fired. */
const tick = () => new Promise((resolve) => setImmediate(resolve));
const blocked = (w: { emitted: { event: string; data: unknown }[] }) => w.emitted.filter((e) => e.event === HERDR_BLOCKED);

test("the main session holds a label while the epic waits for /approve, and releases it on /approve", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const w = setup();
	await w.start();
	await tick();
	assert.deepEqual(blocked(w), [up(WAITING)]);
	await w.command("approve", "");
	assert.deepEqual(blocked(w), [up(WAITING), down]);
});

test("the main session forwards a question box through pi.events", async () => {
	const w = setup();
	await w.start();
	await tick();
	await w.emit("ui_prompt_start", { reason: "ui_prompt", kind: "select", title: "Which model?" }, w.ctx);
	await w.emit("ui_prompt_end", { reason: "ui_prompt" }, w.ctx);
	assert.deepEqual(blocked(w), [up("Which model?"), down]);
});

test("auto on releases the /approve label", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const w = setup();
	await w.start();
	await tick();
	assert.deepEqual(blocked(w), [up(WAITING)]);
	await w.command("auto", "on");
	assert.deepEqual(blocked(w), [up(WAITING), down]);
});

test("a /reload re-emits the held label through the new pi.events, and a core without a holder gets one", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const w = setup();
	await w.start();
	await tick();
	assert.deepEqual(blocked(w), [up(WAITING)]);
	await w.emit("ui_prompt_start", { reason: "ui_prompt", kind: "input", title: "Name?" }, w.ctx);
	await w.emit("session_shutdown", { reason: "reload" }, w.ctx);
	const next = setup();
	await next.emit("session_start", { reason: "reload" }, next.ctx);
	await tick();
	assert.deepEqual(blocked(next), [up("Name?"), up(WAITING)]);
	// The old Pi hears nothing more.
	assert.equal(blocked(w).length, 2);
	// A core made before this task has no holder: the next session makes one and the label is held.
	await next.emit("session_shutdown", { reason: "reload" }, next.ctx);
	for (const core of cores().values()) delete (core as { herdr?: unknown }).herdr;
	const last = setup();
	await last.emit("session_start", { reason: "reload" }, last.ctx);
	await tick();
	assert.deepEqual(blocked(last), [up(WAITING)]);
	await last.command("approve", "");
	assert.deepEqual(blocked(last), [up(WAITING), down]);
});

test("a subagent session makes no holder", async () => {
	process.env.PSTACK_SUBAGENT_ID = "a1";
	const cored = cores().size;
	const w = setup();
	await w.start();
	await tick();
	await w.emit("ui_prompt_start", { reason: "ui_prompt", kind: "select", title: "Which?" }, w.ctx);
	await w.emit("ui_prompt_end", { reason: "ui_prompt" }, w.ctx);
	assert.deepEqual(w.emitted, []);
	assert.equal(cores().size, cored, "a subagent makes no core, so no holder");
});

test("a session in the sandbox, or without a TUI, makes no holder", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	process.env.PSTACK_IN_SANDBOX = "1";
	const inSandbox = setup();
	await inSandbox.start();
	await tick();
	await inSandbox.emit("ui_prompt_start", { reason: "ui_prompt", kind: "select" }, inSandbox.ctx);
	assert.deepEqual(inSandbox.emitted, []);
	delete process.env.PSTACK_IN_SANDBOX;
	for (const core of [...cores().values()]) core.stopOwner?.();
	cores().clear();
	const headless = setup(undefined, undefined, { hasUI: false });
	await headless.start();
	await tick();
	await headless.emit("ui_prompt_start", { reason: "ui_prompt", kind: "select" }, headless.ctx);
	assert.deepEqual(headless.emitted, []);
	assert.ok(dirs.repo);
});

test("pause records holds and emits nothing until resume, which emits each hold once", () => {
	const { sent, herdr } = holder();
	herdr.waiting("old");
	sent.length = 0;
	const resume = herdr.pause();
	herdr.waiting("new");
	herdr.prompt(true, "Pick");
	herdr.prompt(true, "Gone");
	herdr.prompt(false);
	assert.deepEqual(sent, []);
	resume();
	assert.deepEqual(sent, [up("Pick"), up("new")]);
	resume();
	assert.equal(sent.length, 2, "a second resume emits nothing");
	// A later pause supersedes an earlier one's resume.
	sent.length = 0;
	const first = herdr.pause();
	const second = herdr.pause();
	first();
	assert.deepEqual(sent, []);
	second();
	assert.deepEqual(sent, [up("Pick"), up("new")]);
});

test("a session_start of any reason emits each hold exactly once, after every handler has run", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const first = setup();
	await first.start();
	await tick();
	assert.deepEqual(blocked(first), [up(WAITING)]);
	await first.emit("ui_prompt_start", { reason: "ui_prompt", kind: "input", title: "Name?" }, first.ctx);
	let current = first;
	for (const reason of ["reload", "new", "resume", "fork"]) {
		// A question box left open does not survive a session switch; a reload keeps it.
		await current.emit("session_shutdown", { reason }, current.ctx);
		current = setup();
		await current.emit("session_start", { reason }, current.ctx);
		assert.deepEqual(blocked(current), [], `${reason}: nothing is emitted while the other extensions' handlers may still run`);
		await tick();
		assert.deepEqual(blocked(current), reason === "reload" ? [up("Name?"), up(WAITING)] : [up(WAITING)], reason);
		await tick();
		assert.equal(blocked(current).length, reason === "reload" ? 2 : 1, `${reason}: no second emit`);
		if (reason === "reload") await current.emit("ui_prompt_end", { reason: "ui_prompt" }, current.ctx);
	}
});

test("a label that changes while session_start is running is emitted once, at the end", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const w = setup();
	await w.start();
	await w.command("approve", "");
	await tick();
	assert.deepEqual(blocked(w), []);
});
