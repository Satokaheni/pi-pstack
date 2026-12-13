import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentsView, formatCost, mountDashboard, tabBar, type EpicView } from "../extensions/pstack/dashboard.ts";
import { epicView } from "../extensions/pstack/index.ts";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import type { SubagentManager, SubagentRun } from "../extensions/pstack/runner.ts";

const theme: any = {
	fg: (_color: string, text: string) => `\x1b[3m${text}\x1b[0m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
	inverse: (text: string) => `\x1b[7m${text}\x1b[0m`,
};
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function run(id: string, story: string | undefined, over: Partial<SubagentRun> = {}): SubagentRun {
	return { id, label: `label ${id}`, agent: "x", cwd: ".", background: true, status: "done", startedAt: 0, endedAt: 1000, cost: 0, turns: 0, output: "ok", stderr: "", story, done: Promise.resolve(undefined as never), ...over } as SubagentRun;
}

function fakeManager(runs: SubagentRun[], unsubscribe = () => {}) {
	return {
		runs,
		running: () => runs.filter((r) => r.status === "running"),
		subscribe: () => unsubscribe,
		stop: () => true,
		clearFinished: () => {},
	} as unknown as SubagentManager;
}

const epic: EpicView = {
	line: "checkout-flow · wave 2/3",
	auto: true,
	orchestrator: true,
	stories: [
		{ id: "a", title: "Cart totals", detail: "wave 2 · code review 2/3", stuck: false },
		{ id: "b", title: "Payment form", detail: "waiting on merge #12, #14", stuck: true },
	],
};

test("loads extension TypeScript", () => assert.equal(formatCost(0.5), "$0.50"));

test("tab bar shows epic, AUTO, ORCH", () => {
	const bar = tabBar(fakeManager([]), theme, "chat", 120, epic);
	const text = strip(bar);
	for (const part of ["checkout-flow · wave 2/3", "AUTO", "ORCH"]) assert.ok(text.includes(part), part);
	assert.equal(visibleWidth(bar), 120);
	const plain = strip(tabBar(fakeManager([]), theme, "chat", 120, { ...epic, auto: false, orchestrator: false }));
	assert.ok(!plain.includes("AUTO") && !plain.includes("ORCH"));
	assert.ok(!strip(tabBar(fakeManager([]), theme, "chat", 120)).includes("checkout-flow"));
});

test("agents tab groups by story", () => {
	const runs = [run("r1", "b"), run("r2", "a"), run("r3", "a"), run("r4", undefined)];
	const view = new AgentsView(theme, fakeManager(runs), () => [], () => 40, () => {}, () => {}, () => epic);
	const lines = view.render(100);
	for (const line of lines) assert.equal(visibleWidth(line), 100);
	const text = lines.map(strip);
	const at = (needle: string) => text.findIndex((l) => l.includes(needle));
	const [a, b, other] = [at("Cart totals"), at("Payment form"), at("Other")];
	assert.ok(a > 0 && b > a && other > b, `headings in order: ${a} ${b} ${other}`);
	assert.ok(text[a].includes("wave 2 · code review 2/3"));
	assert.ok(text[b].includes("waiting on merge #12, #14"));
	assert.ok(at("label r2") > a && at("label r3") > a && at("label r2") < b && at("label r3") < b);
	assert.ok(at("label r1") > b && at("label r1") < other);
	assert.ok(at("label r4") > other);
});

test("agents tab selection follows the grouped order", () => {
	const runs = [run("r1", "b"), run("r2", "a")];
	let closed: unknown;
	const view = new AgentsView(theme, fakeManager(runs), () => [], () => 40, (r) => (closed = r), () => {}, () => epic);
	view.render(100);
	// Display order is r2 (story a) then r1 (story b); selection starts on the last run, r1.
	view.handleInput("\x1b[A");
	view.handleInput("\r");
	assert.equal((closed as { report: SubagentRun }).report.id, "r2");
});

function story(id: string, wave: number, over: Partial<StoryState> = {}, dependsOn: string[] = []): StoryState {
	return { spec: { id, title: `Story ${id}`, acceptance: [], dependsOn }, wave, stage: "code-review", rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [], ...over };
}

test("epicView builds the line, details and stuck flag from the epic state", () => {
	const state: EpicState = {
		...startEpic("checkout flow", "epic", Date.UTC(2026, 11, 12)),
		phase: "running",
		approved: true,
		order: ["a", "b", "c", "d"],
		stories: {
			a: story("a", 1, { stage: "done", prUrl: "https://github.com/o/r/pull/12" }),
			b: story("b", 1, { stage: "done", prUrl: "https://github.com/o/r/pull/14" }),
			c: story("c", 2, { stage: "code-review", rounds: { code: 1 } }),
			d: story("d", 3, { stage: "impl" }, ["a", "b"]),
		},
	};
	const merged = new Set<string>(["https://github.com/o/r/pull/12"]);
	const view = epicView({ state, config: DEFAULT_WORKFLOW, auto: true, mergedPrs: merged }, true);
	assert.equal(view.line, "checkout-flow · wave 2/3");
	assert.equal(view.auto, true);
	assert.equal(view.orchestrator, true);
	assert.deepEqual(view.stories.map((s) => s.id), ["a", "b", "c", "d"]);
	assert.equal(view.stories[2].detail, "wave 2 · code review 2/3");
	assert.equal(view.stories[3].detail, "waiting on merge #14");
	const stuck = epicView({ state: { ...state, stories: { ...state.stories, c: story("c", 2, { stage: "stuck", stuckAt: { loop: "code", stage: "code-review" }, rounds: { code: 3 } }) } }, config: DEFAULT_WORKFLOW, auto: false, mergedPrs: merged }, false);
	assert.equal(stuck.stories[2].stuck, true);
	assert.equal(stuck.stories[2].detail, "wave 2 · stuck at code review 3/3");
	assert.equal(epicView({ state: { ...state, phase: "awaiting-approval" }, config: DEFAULT_WORKFLOW, auto: false, mergedPrs: merged }, false).line, "checkout-flow · awaiting approval");
});

// ---- the redraw timer ----

const realSet = globalThis.setInterval;
const realClear = globalThis.clearInterval;
afterEach(() => {
	globalThis.setInterval = realSet;
	globalThis.clearInterval = realClear;
});

function spyTimers() {
	const live = new Set<unknown>();
	globalThis.setInterval = ((fn: () => void, ms: number) => {
		const handle = realSet(fn, ms);
		handle.unref?.();
		live.add(handle);
		return handle;
	}) as typeof setInterval;
	globalThis.clearInterval = ((handle: never) => {
		live.delete(handle);
		realClear(handle);
	}) as typeof clearInterval;
	return live;
}

const fakeTui: any = { terminal: { columns: 120, rows: 40 }, requestRender: () => {}, showOverlay: () => ({ hide: () => {} }) };

test("the redraw timer is cleared when nothing is mounted", () => {
	const live = spyTimers();
	const runs = [run("r1", undefined, { status: "running" })];
	// setWidget never calls the factory: the widget is not mounted (a replaced runtime's UI).
	const dash = mountDashboard(() => {}, fakeManager(runs), () => [], () => "tabs");
	dash.refresh();
	assert.equal(live.size, 0);
});

test("dispose clears the timer and unsubscribes", () => {
	const live = spyTimers();
	let unsubscribed = 0;
	const runs = [run("r1", undefined, { status: "running" })];
	let factory: ((tui: any, theme: any) => unknown) | undefined;
	const dash = mountDashboard((f) => (factory = f as never), fakeManager(runs, () => unsubscribed++), () => [], () => "tabs");
	dash.refresh();
	factory?.(fakeTui, theme);
	dash.refresh();
	assert.equal(live.size, 1);
	dash.dispose();
	assert.equal(live.size, 0);
	assert.equal(unsubscribed, 1);
	dash.refresh();
	assert.equal(live.size, 0);
});
