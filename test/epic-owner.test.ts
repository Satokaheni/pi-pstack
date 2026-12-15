// Two Pi windows on one checkout share the epic's state.json: only the window that owns the epic drives it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, test } from "node:test";
import { cores, PiLink } from "../extensions/pstack/core.ts";
import { tabBar } from "../extensions/pstack/dashboard.ts";
import type { OrchestratorDeps } from "../extensions/pstack/effects.ts";
import { epicView } from "../extensions/pstack/index.ts";
import { Orchestrator } from "../extensions/pstack/orchestrator.ts";
import { claimEpic, HEARTBEAT_MS, type Owner } from "../extensions/pstack/owners.ts";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";
import type { Steps } from "../extensions/pstack/steps.ts";
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";
import { ALL_MODELS, dirs, fakePi, FakeManager, freshDirs, readState, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const READ_ONLY = "epic Version endpoint is driven by another Pi window";
const A: Owner = { instance: "windowa", pid: 1001 };
const B: Owner = { instance: "windowb", pid: 1002 };

interface WindowOptions {
	/** Whether an owner's pid is alive; a dead pid by default. */
	pidAlive?: (pid: number) => boolean;
	/** Runs a test or check command; passes at once by default. */
	runCommand?: (command: string) => Promise<{ code: number; output: string; timedOut: boolean }>;
	/** Opens a PR; the fake URL by default. */
	openPr?: () => Promise<string>;
	ui?: Record<string, unknown>;
}

/** One Pi window's orchestrator on the shared repository, with its own clock and its own view of which owners are alive. */
function window(owner: Owner, alive: (o: Owner) => boolean, options: WindowOptions = {}) {
	const clock = { now: 1_000_000 };
	const commands: string[] = [];
	const notes: string[] = [];
	/** Every git and gh call, and every PR opened: what reaches outside pstack. */
	const outside: string[] = [];
	const fake = fakePi();
	const link = new PiLink();
	link.bind(fake.pi);
	const manager = new FakeManager();
	const deps: OrchestratorDeps = {
		home: dirs.home,
		now: () => Date.UTC(2026, 11, 12, 9, 30),
		runCommand: async (command) => {
			commands.push(command);
			return options.runCommand ? options.runCommand(command) : { code: 0, output: "ok", timedOut: false };
		},
		openPr: async () => {
			outside.push("open pr");
			return options.openPr ? options.openPr() : "https://github.com/o/r/pull/9";
		},
		exec: async (file, args) => {
			outside.push(`${file} ${args.join(" ")}`);
			return { stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "" };
		},
		createWorktree: async () => ({ branch: "pstack/s1-a1", dir: dirs.wt }),
		fetchPrState: async () => undefined,
	};
	const orchestrator = new Orchestrator(link, manager, deps, PKG_DIR, (run) => run.output, new PlainSandbox(deps), undefined, {
		owner,
		alive,
		pidAlive: options.pidAlive ?? (() => false),
		now: () => clock.now,
	});
	const ctx = {
		cwd: dirs.repo,
		hasUI: true,
		ui: {
			notify: (message: string) => notes.push(message),
			confirm: async () => true,
			select: async () => undefined,
			setWidget: () => {},
			...options.ui,
		},
		modelRegistry: {
			getAvailable: () => ALL_MODELS.map((ref) => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1) })),
		},
		model: undefined,
		thinkingLevel: "off",
		sessionManager: { getEntries: () => [], getSessionId: () => "test-session", getSessionFile: () => undefined },
	} as never;
	return { orchestrator, manager, commands, notes, outside, clock, ctx, messages: fake.messages, nextMessage: fake.nextMessage };
}

const stateFile = (slug: string): string => join(epicDir(dirs.repo, slug), "state.json");
const ownerOf = (slug: string): string => JSON.parse(readFileSync(join(dirs.repo, ".pi", "pstack", "epics", slug, "owner.json"), "utf8")).instance;

test("a second window on the same repo neither redoes due effects nor saves the epic", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a7"] });
	const a = window(A, () => true);
	const message = a.nextMessage();
	await a.orchestrator.sessionStart(a.ctx);
	await message;
	assert.deepEqual(a.commands, ["npm test"]);
	assert.equal(ownerOf(state.slug), A.instance);
	// The first window is alive: the second shows the epic and leaves it alone.
	const before = readFileSync(stateFile(state.slug), "utf8");
	const b = window(B, (o) => o.instance === A.instance);
	await b.orchestrator.sessionStart(b.ctx);
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(b.commands, []);
	assert.equal(b.messages.length, 0);
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
	assert.equal(b.orchestrator.ownsEpic(), false);
	assert.ok(b.notes.includes(READ_ONLY), b.notes.join("\n"));
	assert.equal(ownerOf(state.slug), A.instance);
});

test("a second window with a broken workflow.json does not save the epic", async () => {
	const state = saveSmall({ stage: "code", running: ["a7"] });
	claimEpic(dirs.repo, state.slug, A, 0, () => true);
	const before = readFileSync(stateFile(state.slug), "utf8");
	mkdirSync(join(dirs.repo, ".pi", "pstack"), { recursive: true });
	writeFileSync(join(dirs.repo, ".pi", "pstack", "workflow.json"), "{ not json");
	const b = window(B, (o) => o.instance === A.instance);
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
	assert.equal(b.orchestrator.ownsEpic(), false);
});

test("a second window's role spawn is refused with the read-only text", async () => {
	saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true });
	const a = window(A, () => true);
	await a.orchestrator.sessionStart(a.ctx);
	const b = window(B, (o) => o.instance === A.instance);
	await b.orchestrator.sessionStart(b.ctx);
	const text = await b.orchestrator.roleTask({ role: "code-writer", story: "s1", description: "write code", prompt: "p" }, undefined, b.ctx);
	assert.equal(text, READ_ONLY);
	assert.equal(b.manager.started.length, 0);
	// The owner still spawns.
	assert.match(await a.orchestrator.roleTask({ role: "code-writer", story: "s1", description: "write code", prompt: "p" }, undefined, a.ctx), /Started subagent/);
});

test("every epic command and write in a second window answers with the read-only text", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true }, { phase: "awaiting-approval", approved: false });
	const a = window(A, () => true);
	await a.orchestrator.sessionStart(a.ctx);
	const b = window(B, (o) => o.instance === A.instance);
	await b.orchestrator.sessionStart(b.ctx);
	const before = readFileSync(stateFile(state.slug), "utf8");
	b.notes.length = 0;
	b.orchestrator.approveCommand(b.ctx);
	b.orchestrator.autoCommand("on", b.ctx);
	await b.orchestrator.storyCommand("s1 pass", b.ctx);
	b.orchestrator.replanCommand("spec", b.ctx);
	assert.deepEqual(b.notes, [READ_ONLY, READ_ONLY, READ_ONLY, READ_ONLY]);
	assert.equal(await b.orchestrator.epicTool({ action: "start", name: "Another", size: "tiny" }, b.ctx), READ_ONLY);
	assert.equal(await b.orchestrator.epicTool({ action: "flag_risky", story: "s1", risky: true }, b.ctx), READ_ONLY);
	assert.deepEqual(b.orchestrator.approvedByUser(), [READ_ONLY]);
	assert.deepEqual(b.orchestrator.applyCuratorEdit("code-writer"), [READ_ONLY]);
	assert.match(await b.orchestrator.epicTool({ action: "status" }, b.ctx), new RegExp(`^${READ_ONLY}`));
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
	assert.equal(b.manager.started.length, 0);
});

test("a second window claims the epic once the first owner is stale, and then resumes it", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true });
	let aAlive = true;
	let aSees = (_o: Owner): boolean => true;
	const a = window(A, (o) => aSees(o));
	await a.orchestrator.sessionStart(a.ctx);
	// What the first window saved last before it stopped: a role run and its tests due.
	saveEpic(dirs.repo, { ...readState(state.slug), stories: { s1: { ...readState(state.slug).stories.s1, testsPending: true, testCommand: "npm test", running: ["a3"] } } });
	const b = window(B, (o) => o.instance === A.instance && aAlive);
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(b.orchestrator.ownsEpic(), false);
	aAlive = false;
	// Within 30 s of its last check the second window keeps its answer.
	b.clock.now += HEARTBEAT_MS - 1;
	assert.equal(b.orchestrator.ownsEpic(), false);
	assert.deepEqual(b.commands, []);
	b.clock.now += 1;
	const message = b.nextMessage();
	assert.equal(b.orchestrator.ownsEpic(), true);
	assert.match(await message, /Took over epic "Version endpoint"/);
	assert.deepEqual(b.commands, ["npm test"]);
	assert.equal(ownerOf(state.slug), B.instance);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, []);
	assert.equal(saved.testsPending, undefined);
	// The first window, back after its check expires, no longer drives it.
	aSees = (o) => o.instance === B.instance;
	a.clock.now += HEARTBEAT_MS;
	assert.equal(a.orchestrator.ownsEpic(), false);
	assert.equal(ownerOf(state.slug), B.instance);
});

test("ownsEpic takes the lock at most once per 30 s", async () => {
	const state = saveSmall({ stage: "code" });
	let asked = 0;
	claimEpic(dirs.repo, state.slug, A, 0, () => true);
	const b = window(B, (o) => {
		asked++;
		return o.instance === A.instance;
	});
	await b.orchestrator.sessionStart(b.ctx);
	const first = asked;
	assert.ok(first >= 1);
	for (let i = 0; i < 5; i++) b.orchestrator.ownsEpic();
	await b.orchestrator.epicTool({ action: "status" }, b.ctx);
	assert.equal(asked, first);
	b.clock.now += HEARTBEAT_MS;
	b.orchestrator.ownsEpic();
	assert.equal(asked, first + 1);
});

test("the second window's dashboard shows the epic read-only and re-reads state.json at most every 30 s", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true });
	const a = window(A, () => true);
	await a.orchestrator.sessionStart(a.ctx);
	const b = window(B, (o) => o.instance === A.instance);
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(b.orchestrator.readOnly(), true);
	assert.equal(a.orchestrator.readOnly(), false);
	const view = epicView(b.orchestrator.snapshot(), true, false, "", b.orchestrator.readOnly());
	const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s } as never;
	const manager = new FakeManager();
	assert.match(tabBar(manager, theme, "chat", 200, view), /version-endpoint · wave 1\/1 \(read-only: driven by another Pi window\)/);
	assert.doesNotMatch(tabBar(manager, theme, "chat", 200, epicView(a.orchestrator.snapshot(), true, false, "", false)), /read-only/);
	// The owner flags the story risky; the reader sees it only once 30 s have passed since it last read.
	assert.match(await a.orchestrator.epicTool({ action: "flag_risky", story: "s1", risky: true }, a.ctx), /flagged risky/);
	b.clock.now += HEARTBEAT_MS - 1;
	assert.equal(b.orchestrator.snapshot()?.state.stories.s1.risky, false);
	b.clock.now += 1;
	assert.equal(b.orchestrator.snapshot()?.state.stories.s1.risky, true);
	assert.equal(readState(state.slug).stories.s1.risky, true);
});

test("the core's heartbeat runs from its creation until quit; a reload keeps it", async () => {
	const w = setup();
	await w.start();
	const core = cores().get(dirs.repo);
	assert.ok(core?.owner, "the core holds the process's owner");
	assert.equal(core.owner.pid, process.pid);
	const beat = join(dirs.repo, ".pi", "pstack", "owners", `${core.owner.instance}.json`);
	assert.equal(existsSync(beat), true);
	await w.emit("session_shutdown", { reason: "reload" }, w.ctx);
	assert.equal(existsSync(beat), true, "the core survives a reload, and so does its heartbeat");
	const again = setup();
	await again.start();
	assert.equal(cores().get(dirs.repo), core);
	await again.emit("session_shutdown", { reason: "quit" }, again.ctx);
	assert.equal(existsSync(beat), false);
});

test("at each beat a window shows another window's new epic read-only, and takes it over once that window stops", async () => {
	let aAlive = true;
	const b = window(B, (o) => o.instance === A.instance && aAlive);
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(b.orchestrator.snapshot(), undefined);
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	claimEpic(dirs.repo, state.slug, A, 0, () => true);
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.snapshot()?.state.slug, state.slug);
	assert.equal(b.orchestrator.readOnly(), true);
	assert.deepEqual(b.commands, []);
	aAlive = false;
	b.clock.now += HEARTBEAT_MS;
	const message = b.nextMessage();
	b.orchestrator.checkOwner();
	assert.match(await message, /Took over epic "Version endpoint"/);
	assert.equal(b.orchestrator.readOnly(), false);
	assert.deepEqual(b.commands, ["npm test"]);
	assert.deepEqual(readState(state.slug).stories.s1.running, []);
});

// ---- a window that loses the epic ----

/** Lint, then the PR: a story whose passing check opens its PR. */
const LINT_THEN_PR: Steps = {
	project: [{ id: "approval", kind: "approval", sizes: ["small", "epic"] }],
	story: [
		{ id: "code", kind: "write", agent: "code-writer", tested: true, rounds: 3 },
		{ id: "lint", kind: "check", command: "npm run lint", onFail: "code" },
		{ id: "pr", kind: "pr" },
	],
};
const LOST = `not saved: ${READ_ONLY}`;
const PUSHES = (calls: string[]) => calls.filter((c) => c === "open pr" || c.startsWith("git push") || c.startsWith("gh "));

test("a commit refused after the window loses the epic returns the refusal note, and its follow-on effects do not run", async () => {
	const state = saveSmall({ stage: "lint", checkPending: true, worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps: LINT_THEN_PR });
	let bTook = false;
	let release: (() => void) | undefined;
	const lint = new Promise<void>((done) => (release = done));
	const a = window(A, (o) => o.instance === B.instance && bTook, {
		runCommand: async () => {
			await lint;
			return { code: 0, output: "ok", timedOut: false };
		},
	});
	const message = a.nextMessage();
	await a.orchestrator.sessionStart(a.ctx);
	await new Promise((done) => setTimeout(done, 20));
	assert.deepEqual(a.commands, ["npm run lint"], "A's check runs");
	// While A's check runs, B takes the epic over (A looked stopped to it) and redoes the check, which opens the PR.
	const b = window(B, () => false);
	const bMessage = b.nextMessage();
	await b.orchestrator.sessionStart(b.ctx);
	bTook = true;
	await bMessage;
	assert.equal(ownerOf(state.slug), B.instance);
	assert.equal(PUSHES(b.outside).length > 0, true, "B opens the PR");
	release?.();
	const text = await message;
	assert.match(text, /Story s1: `npm run lint` passed\./);
	assert.ok(text.includes(LOST), text);
	assert.deepEqual(PUSHES(a.outside), [], "A neither pushes nor opens a PR");
	assert.equal(a.notes.filter((n) => n.includes(READ_ONLY)).length, 1, `A is told once: ${a.notes.join(" | ")}`);
});

test("a window that loses the epic stops a batch before each step that reaches outside pstack", async () => {
	const state = saveSmall({ stage: "pr", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true }, { steps: LINT_THEN_PR });
	let gh = false;
	const a = window(A, (o) => o.instance === B.instance, {
		openPr: async () => {
			if (!gh) throw new Error("gh: not logged in");
			return "https://github.com/o/r/pull/9";
		},
	});
	const first = a.nextMessage();
	await a.orchestrator.sessionStart(a.ctx);
	assert.match(await first, /PR could not be opened: gh: not logged in/);
	gh = true;
	// B claims the epic before A's retried PR reaches git or gh.
	claimEpic(dirs.repo, state.slug, B, 0, () => false);
	a.outside.length = 0;
	const message = a.nextMessage();
	await a.orchestrator.storyCommand("s1 retry", a.ctx);
	const text = await message;
	assert.match(text, new RegExp(`not done: ${READ_ONLY}`));
	assert.deepEqual(PUSHES(a.outside), []);
});

test("/story drop: a window that loses the epic while the confirm is open runs no cleanup", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", base: "main", started: true, prUrl: "https://github.com/o/r/pull/3", issue: 7 });
	let bTook = false;
	const a = window(A, (o) => o.instance === B.instance && bTook, {
		ui: {
			confirm: async () => {
				claimEpic(dirs.repo, state.slug, B, 0, () => false);
				bTook = true;
				return true;
			},
		},
	});
	await a.orchestrator.sessionStart(a.ctx);
	a.outside.length = 0;
	const before = readFileSync(stateFile(state.slug), "utf8");
	await a.orchestrator.storyCommand("s1 drop", a.ctx);
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(PUSHES(a.outside), [], "no PR or issue closed");
	assert.ok(!a.outside.some((c) => c.includes("worktree")), a.outside.join(" | "));
	assert.ok(!a.notes.some((n) => /done/.test(n) && n.startsWith("/story")), a.notes.join(" | "));
	assert.ok(a.notes.some((n) => n.includes(READ_ONLY)));
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
});

test("the window that loses the epic is told once", async () => {
	const state = saveSmall({ stage: "code" });
	let bTook = false;
	const a = window(A, (o) => o.instance === B.instance && bTook);
	await a.orchestrator.sessionStart(a.ctx);
	a.notes.length = 0;
	claimEpic(dirs.repo, state.slug, B, 0, () => false);
	bTook = true;
	for (let i = 0; i < 3; i++) {
		a.clock.now += HEARTBEAT_MS;
		a.orchestrator.checkOwner();
	}
	assert.equal(a.orchestrator.readOnly(), true);
	assert.deepEqual(a.notes.filter((n) => n.includes(READ_ONLY)).length, 1, a.notes.join(" | "));
});

test("a window that just woke defers taking over an owner whose pid is alive for 45 s", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: dirs.wt, branch: "pstack/s1", started: true });
	claimEpic(dirs.repo, state.slug, A, 0, () => true);
	let aBeats = true;
	let aPid = true;
	const b = window(B, (o) => o.instance === A.instance && aBeats, { pidAlive: (pid) => pid === A.pid && aPid });
	await b.orchestrator.sessionStart(b.ctx);
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), true);
	// Both windows slept 200 s: A's heartbeat is stale, but its pid is alive, so B waits for A to beat.
	aBeats = false;
	b.clock.now += 200_000;
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), true, "no takeover just after waking");
	b.clock.now += HEARTBEAT_MS;
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), true, "30 s after waking");
	assert.deepEqual(b.commands, []);
	// 45 s after waking A still has not beaten: B takes the epic over.
	b.clock.now += 15_000;
	const message = b.nextMessage();
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), false);
	assert.match(await message, /Took over epic/);
	assert.equal(ownerOf(state.slug), B.instance);
});

test("a window that just woke takes over an owner whose pid is dead at once", async () => {
	const state = saveSmall({ stage: "code" });
	claimEpic(dirs.repo, state.slug, A, 0, () => true);
	let aBeats = true;
	const b = window(B, (o) => o.instance === A.instance && aBeats, { pidAlive: () => false });
	await b.orchestrator.sessionStart(b.ctx);
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), true);
	aBeats = false;
	b.clock.now += 200_000;
	b.orchestrator.checkOwner();
	assert.equal(b.orchestrator.readOnly(), false);
	assert.equal(ownerOf(state.slug), B.instance);
});

// ---- a save refused between the cached check and the save ----

/** A starts and drives the epic; then B claims it. A's 30 s cached answer still says A drives it, so only the save can tell. */
async function lostAfterCheck(over: Parameters<typeof saveSmall>[1]) {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true }, over);
	const a = window(A, (o) => o.instance === B.instance);
	await a.orchestrator.sessionStart(a.ctx);
	assert.equal(a.orchestrator.ownsEpic(), true);
	claimEpic(dirs.repo, state.slug, B, 0, () => false);
	assert.equal(a.orchestrator.ownsEpic(), true, "the cached answer still says A drives it");
	a.notes.length = 0;
	a.messages.length = 0;
	return { a, state, before: readFileSync(stateFile(state.slug), "utf8") };
}

test("/approve after a refused save shows only the refusal", async () => {
	const { a, state, before } = await lostAfterCheck({ phase: "awaiting-approval", approved: false });
	a.orchestrator.approveCommand(a.ctx);
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(a.notes.filter((n) => n.includes(LOST)).length, 1, a.notes.join(" | "));
	assert.ok(!a.notes.some((n) => /Approved/.test(n)), a.notes.join(" | "));
	assert.deepEqual(a.messages, [], "nothing goes to the orchestrator");
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
});

test("/replan after a refused save shows only the refusal", async () => {
	const { a, state, before } = await lostAfterCheck({ size: "epic", phase: "awaiting-approval", approved: false });
	a.orchestrator.replanCommand("spec", a.ctx);
	await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(a.notes.filter((n) => n.includes(LOST)).length, 1, a.notes.join(" | "));
	assert.ok(!a.notes.some((n) => /back at/.test(n)), a.notes.join(" | "));
	assert.deepEqual(a.messages, [], "nothing goes to the orchestrator");
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
});

test("flag_risky after a refused save returns only the refusal", async () => {
	const { a, state, before } = await lostAfterCheck({});
	const text = await a.orchestrator.epicTool({ action: "flag_risky", story: "s1", risky: true }, a.ctx);
	assert.equal(text, LOST);
	assert.equal(readFileSync(stateFile(state.slug), "utf8"), before);
});

test("a takeover keeps the dead owner's cut-off roles waiting and offers them", async () => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true });
	let aAlive = true;
	const a = window(A, () => true);
	await a.orchestrator.sessionStart(a.ctx);
	// The first window's role runs when it stops: a3 was journaled, a4 was not.
	saveEpic(dirs.repo, { ...readState(state.slug), stories: { s1: { ...readState(state.slug).stories.s1, running: ["a3", "a4"] } } });
	const b = window(B, (o) => o.instance === A.instance && aAlive);
	const offers: unknown[] = [];
	const asked: string[] = [];
	b.orchestrator.resumeHooks = {
		cutOffRoles: (slug) => (asked.push(slug), new Set(["a3"])),
		dismissed: () => {},
		offerRoles: (ui) => offers.push(ui),
	};
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(b.orchestrator.ownsEpic(), false);
	aAlive = false;
	b.clock.now += HEARTBEAT_MS;
	assert.equal(b.orchestrator.ownsEpic(), true);
	assert.deepEqual(asked, [state.slug]);
	const saved = readState(state.slug).stories.s1;
	assert.deepEqual(saved.running, ["a3"]);
	assert.deepEqual(saved.cutOff, ["a3"]);
	assert.equal(offers.length, 1, "the same offer as at startup, for the roles");
});

test("only the window that drives the epic holds the waiting label", async () => {
	saveSmall({ stage: "code" }, { phase: "awaiting-approval", approved: false });
	const label = "epic Version endpoint: waiting for /approve";
	let aSees = (_o: Owner): boolean => true;
	const a = window(A, (o) => aSees(o));
	const heldA: (string | undefined)[] = [];
	a.orchestrator.onWaiting = (text) => heldA.push(text);
	await a.orchestrator.sessionStart(a.ctx);
	assert.equal(heldA.at(-1), label);
	// The second window reads the epic and holds nothing.
	let aAlive = true;
	const b = window(B, (o) => o.instance === A.instance && aAlive);
	const heldB: (string | undefined)[] = [];
	b.orchestrator.onWaiting = (text) => heldB.push(text);
	await b.orchestrator.sessionStart(b.ctx);
	assert.equal(b.orchestrator.ownsEpic(), false);
	assert.deepEqual(heldB.filter((text) => text !== undefined), []);
	// It takes the epic over once the first window stops: the label moves with it.
	aAlive = false;
	b.clock.now += HEARTBEAT_MS;
	assert.equal(b.orchestrator.ownsEpic(), true);
	assert.equal(heldB.at(-1), label);
	aSees = (o) => o.instance === B.instance;
	a.clock.now += HEARTBEAT_MS;
	assert.equal(a.orchestrator.ownsEpic(), false);
	assert.equal(heldA.at(-1), undefined);
});

test("a window whose lock timed out at startup takes the epic over at its next claim, keeping the cut-off roles", async (t) => {
	const state = saveSmall({ stage: "code", worktree: dirs.wt, branch: "pstack/s1", started: true, running: ["a3"] });
	const a = window(A, () => false);
	const offers: unknown[] = [];
	a.orchestrator.resumeHooks = { cutOffRoles: () => new Set(["a3"]), dismissed: () => {}, offerRoles: (ui) => offers.push(ui) };
	// Another window holds the lock all through the wait. The clock jumps at each look, so the wait is short.
	const lock = join(dirs.repo, ".pi", "pstack", "runs.lock");
	const real = Date.now;
	let time = real();
	writeFileSync(lock, "");
	utimesSync(lock, new Date(time + 3_600_000), new Date(time + 3_600_000));
	const clock = t.mock.method(Date, "now", () => (time += 2_000));
	await a.orchestrator.sessionStart(a.ctx);
	clock.mock.restore();
	assert.equal(existsSync(join(dirs.repo, ".pi", "pstack", "epics", state.slug, "owner.json")), false, "not claimed");
	assert.equal(offers.length, 0);
	rmSync(lock);
	a.clock.now += HEARTBEAT_MS;
	a.orchestrator.checkOwner();
	assert.equal(ownerOf(state.slug), A.instance);
	assert.deepEqual(a.orchestrator.epic?.stories.s1.cutOff, ["a3"]);
	assert.deepEqual(a.orchestrator.epic?.stories.s1.running, ["a3"]);
	assert.equal(offers.length, 1);
});
