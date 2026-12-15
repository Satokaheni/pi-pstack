// Two Pi windows on one checkout share the epic's state.json: only the window that owns the epic drives it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";
import { ALL_MODELS, dirs, fakePi, FakeManager, freshDirs, readState, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const READ_ONLY = "epic Version endpoint is driven by another Pi window";
const A: Owner = { instance: "windowa", pid: 1001 };
const B: Owner = { instance: "windowb", pid: 1002 };

/** One Pi window's orchestrator on the shared repository, with its own clock and its own view of which owners are alive. */
function window(owner: Owner, alive: (o: Owner) => boolean) {
	const clock = { now: 1_000_000 };
	const commands: string[] = [];
	const notes: string[] = [];
	const fake = fakePi();
	const link = new PiLink();
	link.bind(fake.pi);
	const manager = new FakeManager();
	const deps: OrchestratorDeps = {
		home: dirs.home,
		now: () => Date.UTC(2026, 11, 12, 9, 30),
		runCommand: async (command) => {
			commands.push(command);
			return { code: 0, output: "ok", timedOut: false };
		},
		openPr: async () => "https://github.com/o/r/pull/9",
		exec: async (_file, args) => ({ stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "" }),
		createWorktree: async () => ({ branch: "pstack/s1-a1", dir: dirs.wt }),
		fetchPrState: async () => undefined,
	};
	const orchestrator = new Orchestrator(link, manager, deps, PKG_DIR, (run) => run.output, new PlainSandbox(deps), undefined, {
		owner,
		alive,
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
		},
		modelRegistry: {
			getAvailable: () => ALL_MODELS.map((ref) => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1) })),
		},
		model: undefined,
		thinkingLevel: "off",
		sessionManager: { getEntries: () => [], getSessionId: () => "test-session", getSessionFile: () => undefined },
	} as never;
	return { orchestrator, manager, commands, notes, clock, ctx, messages: fake.messages, nextMessage: fake.nextMessage };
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
