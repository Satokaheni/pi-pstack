import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { approve, checkSpawn, recordSpawn, startEpic, type EpicState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import {
	ensureExcluded,
	epicDir,
	lessonsFile,
	loadActiveEpic,
	mainCheckoutRoot,
	recoverAfterRestart,
	saveEpic,
} from "../extensions/pstack/store.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let base: string;
let repo: string;
let wt: string;

beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pstack-store-")));
	repo = join(base, "repo");
	wt = join(base, "wt");
	mkdirSync(repo);
	git(repo, "init", "-q");
	git(repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
	git(repo, "worktree", "add", "-q", "-b", "story", wt);
});

after(() => {
	try {
		git(repo, "worktree", "remove", "--force", wt);
	} catch {}
	rmSync(base, { recursive: true, force: true });
});

const same = (a: string | undefined, b: string): void =>
	assert.equal(a && realpathSync(a).toLowerCase(), realpathSync(b).toLowerCase());

test("main root from a worktree", () => {
	same(mainCheckoutRoot(wt), repo);
	same(mainCheckoutRoot(repo), repo);
	assert.equal(mainCheckoutRoot(base), undefined);
});

test("exclude added once", () => {
	ensureExcluded(repo);
	ensureExcluded(repo);
	const file = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
	const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l === ".pi/pstack/");
	assert.equal(lines.length, 1);
});

test("paths live under the main checkout", () => {
	assert.equal(epicDir("/r", "e1").replaceAll("\\", "/"), "/r/.pi/pstack/epics/e1");
	assert.equal(lessonsFile("/r").replaceAll("\\", "/"), "/r/.pi/pstack/lessons-learned.md");
});

test("save and load active epic", () => {
	const old = startEpic("old one", "small", Date.UTC(2026, 0, 1), DEFAULT_STEPS);
	const newer = startEpic("newer one", "small", Date.UTC(2026, 5, 1), DEFAULT_STEPS);
	const done = { ...startEpic("finished", "small", Date.UTC(2026, 10, 1), DEFAULT_STEPS), phase: "done" as const };
	saveEpic(repo, old);
	saveEpic(repo, newer);
	saveEpic(repo, done);
	mkdirSync(epicDir(repo, "corrupt"), { recursive: true });
	writeFileSync(join(epicDir(repo, "corrupt"), "state.json"), "{not json");
	mkdirSync(epicDir(repo, "partial"), { recursive: true });
	writeFileSync(join(epicDir(repo, "partial"), "state.json"), JSON.stringify({ createdAt: Date.UTC(2027, 0, 1), phase: "running" }));
	const loaded = loadActiveEpic(repo);
	assert.deepEqual(loaded.epic, newer);
	assert.deepEqual(loaded.skipped.sort(), ["corrupt", "partial"]);
	assert.deepEqual(readdirSync(epicDir(repo, newer.slug)), ["state.json"]);
	assert.deepEqual(loadActiveEpic(base), { epic: undefined, skipped: [] });
});

test("saving again overwrites the existing state.json", () => {
	const first = startEpic("overwrite me", "small", Date.UTC(2026, 6, 1), DEFAULT_STEPS);
	saveEpic(repo, first);
	const second = { ...first, approved: true, name: "renamed" };
	saveEpic(repo, second);
	assert.deepEqual(loadActiveEpic(repo).epic, second);
	assert.deepEqual(readdirSync(epicDir(repo, first.slug)), ["state.json"]);
});

test("an epic saved without steps loads with the default steps", () => {
	const { steps: _, ...old } = startEpic("before steps", "small", Date.UTC(2026, 8, 1), DEFAULT_STEPS);
	const dir = join(base, "old-epic");
	saveEpic(dir, old as EpicState);
	assert.deepEqual(loadActiveEpic(dir).epic?.steps, DEFAULT_STEPS);
});

test("recover clears running but keeps stage", () => {
	// Built through the public API, then the story is moved to code-review directly.
	let state = approve(startEpic("recover me", "tiny", Date.UTC(2026, 11, 12), DEFAULT_STEPS), DEFAULT_WORKFLOW);
	state.stories.s1.stage = "code-review";
	state.stories.s1.rounds = { code: 1 };
	state = recordSpawn(state, "code-review", "s1", "a3");
	assert.deepEqual(state.stories.s1.running, ["a3"]);
	state.running = ["e1"];
	const snapshot = structuredClone(state);

	const recovered = recoverAfterRestart(state, new Set());
	assert.deepEqual(state, snapshot, "input is not mutated");
	assert.deepEqual(recovered.stories.s1.running, []);
	assert.deepEqual(recovered.running, []);
	assert.equal(recovered.stories.s1.stage, "code-review");
	assert.deepEqual(recovered.stories.s1.rounds, { code: 1 });
	assert.deepEqual(checkSpawn(recovered, DEFAULT_WORKFLOW, "code-review", "s1", false), { ok: true });
});

test("a plan stored before the gate loads as none in a container epic only", () => {
	const plan = { summary: "s", proofMethod: "sandbox" as const, proofDetail: "job", sandboxTarget: "dev", ports: [] };
	const story = (stage: string) => ({ spec: { id: "s1", title: "One", acceptance: [], dependsOn: [] }, wave: 1, stage, rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [], plan });
	for (const [mode, method] of [["container", "none"], ["plain", "sandbox"]] as const) {
		const dir = join(base, `gate-${mode}`);
		const epic = startEpic(`gate ${mode}`, "small", Date.UTC(2026, 8, 2), DEFAULT_STEPS, mode);
		saveEpic(dir, { ...epic, stories: { s1: story("proof") } } as EpicState);
		const loaded = loadActiveEpic(dir).epic;
		assert.equal(loaded?.stories.s1.plan?.proofMethod, method);
		if (mode === "container") assert.equal(loaded?.stories.s1.plan?.proofDetail, "needs a container engine, which isolated agents do not have");
		// A container story saved at its proof step moves past it; a plain one stays for its prover.
		assert.equal(loaded?.stories.s1.stage === "proof", mode === "plain", `${mode}: ${loaded?.stories.s1.stage}`);
	}
});

test("saveEpic retries a transient rename error before giving up", { skip: process.platform !== "win32" }, () => {
	// On Windows, renaming a file over a non-empty directory fails with EPERM, a transient code the shared retry waits on.
	const dir = join(base, "retry-epic");
	const state = startEpic("retry", "tiny", Date.UTC(2026, 11, 14), DEFAULT_STEPS);
	const target = join(epicDir(dir, state.slug), "state.json");
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, "keep"), "x");
	const started = Date.now();
	assert.throws(() => saveEpic(dir, state), (err: NodeJS.ErrnoException) => err.code === "EPERM");
	assert.ok(Date.now() - started >= 75, "waited between retries");
	assert.deepEqual(readdirSync(epicDir(dir, state.slug)).filter((f) => f.endsWith(".tmp")), []);
});
