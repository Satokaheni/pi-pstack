import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentsView, Dashboard, formatCost, mountDashboard, SidePanel, tabBar, type EpicView } from "../extensions/pstack/dashboard.ts";
import { epicView } from "../extensions/pstack/index.ts";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS, type Steps } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";
import type { SubagentManager, SubagentRun } from "../extensions/pstack/runner.ts";
import { SMALL } from "./workflow-helpers.ts";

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
	isolation: "",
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
		...startEpic("checkout flow", "epic", Date.UTC(2026, 11, 12), DEFAULT_STEPS),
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

/** The detail of a one-story epic on `steps` whose story is at `stage` with `rounds` used. */
function detailAt(steps: Steps, stage: string, rounds: Record<string, number> = {}, over: Partial<StoryState> = {}): string | undefined {
	const s = story("s", 1, { stage, rounds, ...over });
	const state: EpicState = { ...startEpic("one story", "epic", Date.UTC(2026, 11, 13), steps), phase: "running", approved: true, order: ["s"], stories: { s } };
	return epicView({ state, config: DEFAULT_WORKFLOW, auto: false, mergedPrs: new Set() }, false).stories[0].detail;
}

test("the default dashboard matches today", () => {
	// Today's STAGE_LOOPS: the counter each default story stage showed.
	const today: Record<string, string | undefined> = {
		impl: "impl",
		"impl-review": "impl",
		tests: "tests",
		"tests-review": "tests",
		code: "code",
		"code-review": "code",
		proof: "proof",
		deslop: undefined,
		thermo: "thermo",
		interrogate: "interrogate",
		pr: undefined,
	};
	assert.deepEqual(DEFAULT_STEPS.story.map((step) => step.id), Object.keys(today));
	for (const [stage, loop] of Object.entries(today)) {
		const rounds = loop ? { [loop]: 1 } : {};
		const shown = loop ? ` 2/${loop === "interrogate" ? 2 : 3}` : "";
		assert.equal(detailAt(DEFAULT_STEPS, stage, rounds), `wave 1 · ${stage.replace(/-/g, " ")}${shown}`, stage);
	}
});

test("a lint check owns no counter display", () => {
	assert.equal(detailAt(SMALL, "lint", { code: 1 }), "wave 1 · lint 2/3");
	assert.equal(detailAt(SMALL, "review", { code: 1 }), "wave 1 · review 2/3");
	assert.equal(detailAt(SMALL, "code", { code: 1 }), "wave 1 · code 2/3");
	assert.equal(detailAt(SMALL, "proof", { proof: 2 }), "wave 1 · proof 3/3");
	// Nothing sends work back to the plan, so it shows no counter; nor does a step this epic lacks.
	assert.equal(detailAt(SMALL, "plan"), "wave 1 · plan");
	assert.equal(detailAt(SMALL, "impl"), "wave 1 · impl");
	assert.equal(detailAt(SMALL, "stuck", { code: 3 }, { stuckAt: { loop: "code", stage: "lint" } }), "wave 1 · stuck at lint 3/3");
});

test("tags show without an epic, and none show when both are off", () => {
	const bar = (view: EpicView) => strip(tabBar(fakeManager([]), theme, "chat", 120, view));
	const none = { stories: [] };
	assert.match(bar({ ...none, auto: false, orchestrator: true }), /ORCH/);
	assert.doesNotMatch(bar({ ...none, auto: false, orchestrator: true }), /AUTO/);
	assert.match(bar({ ...none, auto: true, orchestrator: false }), /AUTO/);
	assert.doesNotMatch(bar({ ...none, auto: true, orchestrator: false }), /ORCH/);
	const off = bar({ ...none, auto: false, orchestrator: false });
	assert.ok(!off.includes("AUTO") && !off.includes("ORCH"));
	assert.deepEqual(epicView(undefined, true, true), { stories: [], auto: true, orchestrator: true, isolation: "" });
});

const NO_ENGINE_STATUS = "not isolated: no container engine answered";

test("the dashboard shows the isolation status", () => {
	const state: EpicState = { ...startEpic("checkout flow", "small", Date.UTC(2026, 11, 14), DEFAULT_STEPS, "container"), phase: "running", approved: true };
	const board = { state, config: DEFAULT_WORKFLOW, auto: false, mergedPrs: new Set<string>() };
	const view = epicView(board, true, false, "not isolated: no container engine answered");
	assert.equal(view.isolation, "container epic · not isolated: no container engine answered");
	const bar = strip(tabBar(fakeManager([]), theme, "chat", 160, view));
	assert.match(bar, /checkout-flow · wave 1\/1 · container epic · not isolated: no container engine answered/);
	// An epic saved before isolation ran plain. Its agents are on the host, whatever the session's status says.
	assert.equal(epicView({ ...board, state: { ...state, isolation: undefined } }, true, false, "isolated: docker").isolation, "plain epic (agents on the host)");
	assert.equal(epicView({ ...board, state: { ...state, isolation: "plain" } }, true, false, NO_ENGINE_STATUS).isolation, "plain epic (agents on the host)");
	assert.doesNotMatch(strip(tabBar(fakeManager([]), theme, "chat", 160, epicView({ ...board, state: { ...state, isolation: "plain" } }, true, false, "isolated: docker"))), /isolated/);
	// With no epic, the session's status alone.
	const idle = epicView(undefined, true, false, "checking isolation...");
	assert.equal(idle.isolation, "checking isolation...");
	assert.match(strip(tabBar(fakeManager([]), theme, "chat", 120, idle)), /ORCH checking isolation\.\.\./);
});

test("a narrow bar cuts the epic line before the tags", () => {
	const bar = tabBar(fakeManager([]), theme, "chat", 34, epic);
	assert.equal(visibleWidth(bar), 34);
	assert.ok(strip(bar).includes("AUTO") && strip(bar).includes("ORCH"));
});

test("narrow widths and CJK titles fit exactly; newlines in titles collapse", () => {
	const wide: EpicView = { ...epic, stories: [{ id: "a", title: "购物车 总计\n合计\t页面", detail: "wave 2\n· code review", stuck: false }] };
	const runs = [run("r1", "a"), run("r2", "zzz")];
	for (const width of [30, 31, 100]) {
		const lines = new AgentsView(theme, fakeManager(runs), () => [], () => 40, () => {}, () => {}, () => wide).render(width);
		for (const line of lines) assert.equal(visibleWidth(line), width);
		assert.ok(lines.every((l) => !l.includes("\n") && !l.includes("\t")));
	}
	const text = new AgentsView(theme, fakeManager(runs), () => [], () => 40, () => {}, () => {}, () => wide).render(100).map(strip);
	assert.ok(text.some((l) => l.includes("a 购物车 总计 合计 页面")));
});

test("a run whose story is not in the epic goes under Other; no epic means no headings", () => {
	const runs = [run("r1", "a"), run("r2", "gone")];
	const text = new AgentsView(theme, fakeManager(runs), () => [], () => 40, () => {}, () => {}, () => epic).render(100).map(strip);
	const other = text.findIndex((l) => l.includes("Other"));
	assert.ok(other > 0 && text.findIndex((l) => l.includes("label r2")) > other);
	let view: EpicView | undefined = epic;
	const live = new AgentsView(theme, fakeManager(runs), () => [], () => 40, () => {}, () => {}, () => view);
	assert.ok(live.render(100).map(strip).some((l) => l.includes("Cart totals")));
	view = undefined;
	const gone = live.render(100).map(strip);
	assert.ok(!gone.some((l) => l.includes("Cart totals") || l.includes("Other")));
	assert.ok(gone.some((l) => l.includes("label r2")));
});

test("epic() is read once per render", () => {
	let calls = 0;
	const view = new AgentsView(theme, fakeManager([run("r1", "a")]), () => [], () => 40, () => {}, () => {}, () => (calls++, epic));
	calls = 0;
	view.render(100);
	assert.equal(calls, 1);
});

test("an orchestrator change refreshes the dashboard", async () => {
	const { Orchestrator } = await import("../extensions/pstack/orchestrator.ts");
	const orch = new Orchestrator({ live: undefined, call: () => undefined, bind() {}, unbind() {} } as never, fakeManager([]), {} as never, ".", () => "");
	let refreshed = 0;
	orch.onChange = () => refreshed++;
	orch.setMode(false);
	assert.equal(refreshed, 1);
	orch.onChange = () => {
		throw new Error("boom");
	};
	orch.setMode(true);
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

test("a factory called after refresh still gets its timer", () => {
	const live = spyTimers();
	let factory: ((tui: any, theme: any) => unknown) | undefined;
	const dash = mountDashboard((f) => (factory = f as never), fakeManager([run("r1", undefined, { status: "running" })]), () => [], () => "tabs");
	dash.refresh();
	factory?.(fakeTui, theme);
	assert.equal(live.size, 1);
	dash.dispose();
});

test("the timer stops when the slot is unmounted", () => {
	const live = spyTimers();
	let factory: ((tui: any, theme: any) => any) | undefined;
	const dash = mountDashboard((f) => (factory = f as never), fakeManager([run("r1", undefined, { status: "running" })]), () => [], () => "tabs");
	dash.refresh();
	const slot = factory?.(fakeTui, theme);
	assert.equal(live.size, 1);
	slot.dispose();
	assert.equal(live.size, 0);
	dash.dispose();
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

test("the dashboard shows refresh pending on a marked run", () => {
	const step = { text: "Write the endpoint", index: 2, total: 5 };
	const marked = run("r1", undefined, { status: "running", endedAt: undefined, step, refreshPending: true });
	const other = run("r2", undefined, { status: "running", endedAt: undefined, step });
	const manager = fakeManager([marked, other]);
	const layouts = {
		rows: new Dashboard(theme, manager, () => []).render(120),
		side: new SidePanel(theme, manager, () => []).render(60),
		agents: new AgentsView(theme, manager, () => [], () => 40, () => {}, () => {}, () => undefined).render(120),
	};
	for (const [name, lines] of Object.entries(layouts)) {
		const text = lines.map(strip);
		const pending = text.filter((line) => line.includes("refresh pending"));
		assert.equal(pending.length, 1, `${name}: ${text.join("\n")}`);
		// On the marked run's own lines, before the next run's.
		const at = text.indexOf(pending[0]);
		assert.ok(at >= text.findIndex((line) => line.includes("label r1")) && at < text.findIndex((line) => line.includes("label r2")), `${name}: ${text.join("\n")}`);
	}
	marked.refreshPending = false;
	assert.ok(!new Dashboard(theme, manager, () => []).render(120).map(strip).some((line) => line.includes("refresh pending")), "cleared once it restarted");
});

test("every layout shows a running subagent's time left, and why it changed", () => {
	const estimates = [{ turn: 4, at: 0, min: 10, max: 20, trend: "up" as const, note: "cause is in two modules" }];
	const now = Date.now();
	const r = run("r1", undefined, { status: "running", startedAt: now - 4 * 60_000, endedAt: undefined, turnAt: now, turnMs: [60_000, 60_000, 60_000, 60_000], turns: 4, estimates, step: { text: "Find the cause", index: 2, total: 6, playbook: "bug-fix" } });
	const manager = fakeManager([r, run("r2", undefined, { estimates })]);
	const layouts = {
		rows: new Dashboard(theme, manager, () => []).render(200),
		side: new SidePanel(theme, manager, () => []).render(70),
		agents: new AgentsView(theme, manager, () => [], () => 40, () => {}, () => {}, () => undefined).render(120),
	};
	for (const [name, lines] of Object.entries(layouts)) {
		const text = lines.map(strip).join("\n");
		assert.equal(text.match(/~10–20 min left/g)?.length, 1, `${name}:\n${text}`);
		assert.match(text, /↑ cause is in two modules/, name);
	}
});

test("a narrow Agents tab drops the model before the time left", () => {
	const r = run("r1", undefined, { status: "running", startedAt: Date.now(), endedAt: undefined, turns: 1, model: "anthropic/claude-a-long-model-name", cost: 1 });
	const at = (width: number) => strip(new AgentsView(theme, fakeManager([r]), () => [], () => 40, () => {}, () => {}, () => undefined, () => "overdue").render(width)[2]);
	assert.match(at(100), /long-model-name.*taking longer than expected · \$1\.00/);
	assert.match(at(60), /label r1 .*taking longer than expected · \$1\.00/);
	assert.doesNotMatch(at(60), /model-name/);
	assert.match(at(30), /label r1 .*\$1\.00/);
});

test("the rows and the side panel make room for the step and the time left", () => {
	const r = run("r1", undefined, { status: "running", startedAt: Date.now(), endedAt: undefined, turns: 1, model: "anthropic/claude-a-long-model-name", cost: 1, step: { text: "Find the cause", index: 2, total: 6, playbook: "bug-fix" } });
	const rows = new Dashboard(theme, fakeManager([r]), () => [], () => "overdue").render(80);
	for (const line of rows) assert.ok(visibleWidth(line) <= 80);
	assert.match(strip(rows[1]), /bug-fix ▰▰▱▱▱▱ 2\/6 .*\$1\.00$/);
	assert.match(strip(rows[1]), /taking longer than expected {2}\$1\.00$/);
	const long = { ...r, label: "a label of twenty-five ch" };
	const tight = strip(new Dashboard(theme, fakeManager([long]), () => [], () => "overdue").render(80)[1]);
	assert.match(tight, /2\/6 .* 0s {2}overdue {2}\$1\.00$/, "the short word when the long one does not fit");
	const free = strip(new Dashboard(theme, fakeManager([{ ...r, cost: 0 }]), () => [], () => "overdue").render(40)[1]);
	assert.match(free, /bug-fix ▰▰▱▱▱▱ 2\/6/, "the step comes before a time that does not fit");
	const wide = strip(new Dashboard(theme, fakeManager([r]), () => [], () => "overdue").render(160)[1]);
	assert.match(wide, /long-model-name.*taking longer than expected {2}\$1\.00$/);
	const side = new SidePanel(theme, fakeManager([r]), () => [], () => "overdue").render(44).map(strip).join("\n");
	assert.match(side, /taking longer than expected · \$1\.00/);
});

test("a time left that comes from outside is the one shown, and a note takes one line", () => {
	const r = run("r1", undefined, { status: "running", startedAt: Date.now(), endedAt: undefined, turns: 1 });
	const view = new AgentsView(theme, fakeManager([r]), () => [], () => 40, () => {}, () => {}, () => undefined, () => "overdue");
	const lines = view.render(60);
	assert.match(lines.map(strip).join("\n"), /taking longer than expected/);
	for (const line of lines) assert.equal(visibleWidth(line), 60);
});

test("epicView puts the time left on each story and on the epic, and says when it waits for approval", () => {
	const HOUR = 3_600_000;
	const state: EpicState = {
		...startEpic("checkout flow", "epic", Date.UTC(2026, 11, 12), DEFAULT_STEPS),
		phase: "running",
		approved: true,
		order: ["a", "b"],
		stories: { a: story("a", 1, { stage: "done" }), b: story("b", 1, { stage: "code" }) },
	};
	const board = { state, config: DEFAULT_WORKFLOW, auto: false, mergedPrs: new Set<string>() };
	const left = { epic: { low: HOUR, high: 2 * HOUR }, stories: { b: { low: HOUR / 2, high: HOUR } } };
	const view = epicView(board, true, false, "", false, left);
	assert.equal(view.line, "checkout-flow · wave 1/1 · ~1–2 h left");
	assert.deepEqual(view.stories.map((s) => s.detail), ["wave 1 · done", "wave 1 · code 1/3 · ~30–60 min left"]);
	const waiting = epicView({ ...board, state: { ...state, phase: "awaiting-approval", approved: false } }, true, false, "", false, left);
	assert.equal(waiting.line, "checkout-flow · awaiting approval · ~1–2 h after approval");
	assert.equal(epicView(board, true).line, "checkout-flow · wave 1/1");
	const resting = epicView(board, true, false, "", false, { epic: { low: 0, high: 0 }, stories: { b: { low: 0, high: 0 } } });
	assert.deepEqual([resting.line, resting.stories[1].detail], ["checkout-flow · wave 1/1", "wave 1 · code 1/3"], "a story that only waits for its PR");
	const at = (over: Partial<EpicState>, auto = false) => epicView({ ...board, state: { ...state, phase: "awaiting-approval", approved: false, ...over } }, true, auto, "", false, left).line;
	assert.match(at({}) ?? "", /after approval$/);
	assert.match(at({ approved: true }) ?? "", /h left$/, "a tiny epic needs no approval");
	assert.match(at({}, true) ?? "", /h left$/, "auto mode skips it");
	assert.match(at({ size: "small", stories: { a: story("a", 1, { stage: "done" }), b: story("b", 1, { stage: "impl" }) } }) ?? "", /h left$/, "its plan comes before the approval");
});
