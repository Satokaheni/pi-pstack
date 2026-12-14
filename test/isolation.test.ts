import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ContainerSandbox, repoHash } from "../extensions/pstack/container.ts";
import type { OrchestratorDeps } from "../extensions/pstack/effects.ts";
import type { ExecLike } from "../extensions/pstack/engine.ts";
import { startEpic } from "../extensions/pstack/epic.ts";
import { chooseSandbox, epicSandboxProblem, PausedSandbox, sessionSandboxProblem } from "../extensions/pstack/isolation.ts";
import { canaryPathEnv } from "../extensions/pstack/probe.ts";
import { PlainSandbox, SandboxPaused } from "../extensions/pstack/sandbox.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import { epicDir, loadActiveEpic, saveEpic } from "../extensions/pstack/store.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = realpathSync(mkdtempSync(join(tmpdir(), "pstack-isolation-")));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

/** A home whose CLAUDE.md names docker, a repo, and a stand-in pi-pstack with the real Containerfile. */
function world() {
	n++;
	const root = join(base, `w${n}`);
	const home = join(root, "home");
	const mainRoot = join(root, "repo");
	const pkgDir = join(root, "pi-pstack");
	mkdirSync(join(pkgDir, "sandbox"), { recursive: true });
	copyFileSync(join(REPO, "sandbox", "Containerfile"), join(pkgDir, "sandbox", "Containerfile"));
	mkdirSync(mainRoot, { recursive: true });
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", "CLAUDE.md"), "Run `docker ps` to list containers.\n");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "auth.json"),
		JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-test-key" }, openai: { type: "oauth", access: "a", refresh: "r", expires: 0 } }),
	);
	writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ packages: ["npm:pi-tuck@1.18.1", { source: "../local-thing" }] }));
	return { home, mainRoot, pkgDir };
}

const deps = (): OrchestratorDeps => ({
	home: "",
	now: () => 1_000,
	runCommand: async () => ({ code: 0, output: "", timedOut: false }),
	openPr: async () => "",
	exec: async () => ({ stdout: "", stderr: "" }),
	createWorktree: async () => ({ branch: "b", dir: "d" }),
	fetchPrState: async () => undefined,
});

interface Call {
	file: string;
	args: string[];
	env?: Record<string, string>;
}
type Reply = { code: number | null; stdout: string; stderr?: string; timedOut?: boolean };

const PROBE = "/opt/pstack/sandbox/probe.mjs";

/** A docker that answers, has no image yet and no container, and replies to the probe with `probe`. */
function engine(calls: Call[], o: { answers?: boolean; probe?: Reply; build?: Reply } = {}): ExecLike {
	return async (file, args, _timeoutMs, opts) => {
		calls.push({ file, args, env: opts?.env });
		if (o.answers === false) return { code: 1, stdout: "" };
		if (file === "where" || file === "which") return { code: 0, stdout: "/usr/bin/docker\n" };
		if (args[0] === "info") return { code: 0, stdout: "linux\n" };
		if (args[0] === "version") return { code: 0, stdout: "27.1.1\n" };
		if (args[0] === "image") return { code: 1, stdout: "", stderr: "No such image" };
		if (args[0] === "build") return o.build ?? { code: 0, stdout: "built" };
		if (args[0] === "container") return { code: 1, stdout: "", stderr: "No such container" };
		if (args.includes(PROBE)) return o.probe ?? { code: 0, stdout: '{"found":[]}\n' };
		return { code: 0, stdout: "" };
	};
}

const valuesOf = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

test("chooseSandbox gives the container when the probe finds nothing", async () => {
	const w = world();
	const calls: Call[] = [];
	const config = { ...DEFAULT_WORKFLOW, isolation: { image: "python:3.12" } };
	const chosen = await chooseSandbox({ ...w, config, deps: deps(), run: engine(calls), generation: 3 });
	assert.equal(chosen.status, "isolated: docker");
	assert.equal(chosen.engine, "docker");
	assert.ok(chosen.sandbox instanceof ContainerSandbox);
	assert.deepEqual(chosen.skipped, ["../local-thing"]);

	// The image: the settings' packages and Pi's pin in its Containerfile, the workflow's base as a build argument.
	const build = calls.find((c) => c.args[0] === "build") as Call;
	assert.ok(build.args.includes("BASE=python:3.12"));
	const containerfile = readFileSync(valuesOf(build.args, "-f")[0], "utf8");
	assert.match(containerfile, /"pi", "install", "npm:pi-tuck@1\.18\.1"/);

	// The container: a name of its own for each choice, and host folders of its own.
	const name = `pstack-${repoHash(w.mainRoot)}-${process.pid}-3`;
	const run = calls.find((c) => c.args[0] === "run") as Call;
	assert.deepEqual(valuesOf(run.args, "--name"), [name]);
	const mounts = valuesOf(run.args, "--mount");
	const pstack = join(w.home, ".pi", "agent", "pstack");
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "outbox", name)},dst=/outbox`), mounts.join("\n"));
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "briefs", name)},dst=/briefs,readonly`), mounts.join("\n"));
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "agents")},dst=/roles/user,readonly`), mounts.join("\n"));
	assert.equal(mounts.filter((m) => m.startsWith("type=bind")).length, 4, "/src, /outbox, /briefs and /roles/user only");

	// The probe: last, right after the start, through the agents' exec path, by its real path.
	const probe = calls.at(-1) as Call;
	assert.deepEqual(probe.args.slice(-3), [name, "node", PROBE]);
	assert.equal(calls.at(-2)?.args.at(-1), "/opt/pstack/sandbox/agent-dir.sh", "nothing ran in the container between its setup and the probe");
	const env = probe.env as Record<string, string>;
	assert.equal(env.PSTACK_CANARY, readFileSync(join(pstack, "canary"), "utf8"));
	assert.equal(env.PSTACK_CANARY_PATH, canaryPathEnv(w.home));
	assert.equal(env.PSTACK_IN_SANDBOX, "1");
	assert.equal(env.ANTHROPIC_API_KEY, "sk-ant-test-key");
	assert.equal(env.OPENAI_API_KEY, undefined, "an OAuth login is not a key");
	for (const key of ["PSTACK_CANARY", "PSTACK_CANARY_PATH", "ANTHROPIC_API_KEY"]) assert.deepEqual(valuesOf(probe.args, "-e").filter((v) => v === key), [key]);
	assert.ok(!probe.args.some((a) => a.includes(env.PSTACK_CANARY) || a.includes("sk-ant")), "values never reach argv");
	assert.ok(!calls.some((c) => c.args[0] === "rm"), "the container stays");
});

test("chooseSandbox falls back with 'not isolated: probe found <what>'", async () => {
	const name = (w: { mainRoot: string }) => `pstack-${repoHash(w.mainRoot)}-${process.pid}-1`;
	const cases: [Reply, string][] = [
		[{ code: 0, stdout: '{"found":["~/.ssh is readable","GH_TOKEN is set"]}' }, "not isolated: probe found ~/.ssh is readable, GH_TOKEN is set"],
		[{ code: 0, stdout: "Segmentation fault" }, "not isolated: probe found the probe gave no result"],
		[{ code: null, stdout: "", timedOut: true }, "not isolated: probe found the probe did not finish"],
		[{ code: 2, stdout: '{"found":[]}' }, "not isolated: probe found the probe exited 2"],
	];
	for (const [probe, status] of cases) {
		const w = world();
		const calls: Call[] = [];
		const chosen = await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls, { probe }) });
		assert.equal(chosen.status, status);
		assert.ok(chosen.sandbox instanceof PlainSandbox);
		const removed = calls.findIndex((c) => c.args[0] === "rm" && c.args.includes(name(w)));
		assert.ok(removed > calls.findIndex((c) => c.args.includes(PROBE)), `${status}: the container that failed the probe is removed`);
	}
});

test("chooseSandbox falls back with 'not isolated: no container engine answered'", async () => {
	const w = world();
	const calls: Call[] = [];
	const chosen = await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls, { answers: false }) });
	assert.equal(chosen.status, "not isolated: no container engine answered");
	assert.ok(chosen.sandbox instanceof PlainSandbox);
	assert.ok(!calls.some((c) => c.args[0] === "build" || c.args[0] === "run"));
});

test("a failed image build falls back to plain with a status naming it", async () => {
	const w = world();
	const calls: Call[] = [];
	const chosen = await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls, { build: { code: 1, stdout: "step 3: npm ERR! 404" } }) });
	assert.match(chosen.status, /^not isolated: docker build of pstack-agent:[0-9a-f]{12} exited 1$/);
	assert.match(chosen.detail ?? "", /npm ERR! 404/);
	assert.ok(chosen.sandbox instanceof PlainSandbox);
	assert.ok(!calls.some((c) => c.args[0] === "run"));
});

const plain = new PlainSandbox(deps());
const container = { sandbox: { mode: "container" } as never, status: "isolated: docker", engine: "docker" as const };
const noEngine = { sandbox: plain, status: "not isolated: no container engine answered" };
const PLAIN_REFUSED = "requireIsolation is on in workflow.json and this epic started without isolation; start a new epic to run it in a container.";

test("epicSandboxProblem: a container epic pauses without a container; requireIsolation refuses plain agents", () => {
	assert.equal(
		epicSandboxProblem("container", noEngine, false),
		"This epic runs in a container, and none is available now (not isolated: no container engine answered). It is paused until the engine answers; type /isolation to check again.",
	);
	assert.equal(epicSandboxProblem("container", container, true), undefined);
	assert.equal(epicSandboxProblem("plain", noEngine, false), undefined);
	assert.equal(epicSandboxProblem("plain", container, false), undefined, "a plain epic stays plain when an engine appears");
	// A plain epic under requireIsolation is refused whatever the session has now.
	assert.equal(epicSandboxProblem("plain", noEngine, true), PLAIN_REFUSED);
	assert.equal(epicSandboxProblem("plain", container, true), PLAIN_REFUSED);
	// The session's own agents: refused only under requireIsolation without a container.
	assert.equal(sessionSandboxProblem(noEngine, true), "requireIsolation is on in workflow.json and agents are not isolated (not isolated: no container engine answered).");
	assert.equal(sessionSandboxProblem(container, true), undefined);
	assert.equal(sessionSandboxProblem(noEngine, false), undefined);
});

test("a container epic runs only with a container of the engine whose volume holds its work", () => {
	assert.equal(epicSandboxProblem("container", container, false, "docker"), undefined, "same engine");
	assert.equal(epicSandboxProblem("container", container, false), undefined, "an epic saved without an engine takes the current one");
	assert.equal(
		epicSandboxProblem("container", { ...container, status: "isolated: podman", engine: "podman" }, false, "docker"),
		"This epic runs in a container, and none is available now (not isolated: this epic's work is in docker's volume). It is paused until the engine answers; type /isolation to check again.",
	);
	assert.equal(startEpic("Other", "small", 0, DEFAULT_STEPS, "container", "podman").engine, "podman");
	assert.equal(startEpic("Other", "small", 0, DEFAULT_STEPS, "plain", "podman").engine, undefined);
});

test("a paused epic's sandbox throws SandboxPaused for every call but stopRun", async () => {
	const why = "This epic runs in a container, and none is available now.";
	const paused = new PausedSandbox(why);
	const calls: (() => Promise<unknown>)[] = [
		() => paused.runCommand(),
		() => paused.git(),
		() => paused.createWorktree(),
		() => paused.removeWorktree(),
		() => paused.exportBranch(),
		() => paused.launchPi(),
		() => paused.seedEpic(),
		() => paused.syncEpic(),
	];
	for (const call of calls) await assert.rejects(call(), (error: Error) => error instanceof SandboxPaused && error.message === why);
	assert.throws(() => paused.toSandboxPath(), SandboxPaused);
	await paused.stopRun();
});

test("an epic saved without isolation loads as plain", () => {
	const mainRoot = join(base, "saved");
	const state = startEpic("Version endpoint", "small", Date.UTC(2026, 11, 14), DEFAULT_STEPS);
	delete state.isolation;
	saveEpic(mainRoot, state);
	assert.equal(JSON.parse(readFileSync(join(epicDir(mainRoot, state.slug), "state.json"), "utf8")).isolation, undefined);
	assert.equal(loadActiveEpic(mainRoot).epic?.isolation, "plain");
	assert.equal(startEpic("Other", "small", 0, DEFAULT_STEPS, "container").isolation, "container");
});
