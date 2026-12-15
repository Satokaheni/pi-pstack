import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ContainerSandbox, repoHash } from "../extensions/pstack/container.ts";
import type { OrchestratorDeps } from "../extensions/pstack/effects.ts";
import type { ExecLike } from "../extensions/pstack/engine.ts";
import { startEpic } from "../extensions/pstack/epic.ts";
import { chooseSandbox, epicSandboxProblem, PausedSandbox, reapDeadContainers, sessionSandboxProblem } from "../extensions/pstack/isolation.ts";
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
	const run = calls.find((c) => c.args[0] === "run") as Call;
	const name = valuesOf(run.args, "--name")[0];
	assert.match(name, new RegExp(`^pstack-${repoHash(w.mainRoot)}-${process.pid}-3-[0-9a-f]{8}$`));
	const mounts = valuesOf(run.args, "--mount");
	const pstack = join(w.home, ".pi", "agent", "pstack");
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "outbox", name)},dst=/outbox`), mounts.join("\n"));
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "briefs", name)},dst=/briefs,readonly`), mounts.join("\n"));
	assert.ok(mounts.includes(`type=bind,src=${join(pstack, "agents")},dst=/roles/user,readonly`), mounts.join("\n"));
	assert.equal(mounts.filter((m) => m.startsWith("type=bind")).length, 4, "/src, /outbox, /briefs and /roles/user only");

	// The probe: last, right after the start, through the agents' exec path, by its real path.
	const probe = calls.at(-1) as Call;
	assert.deepEqual(probe.args.slice(-3), [name, "node", PROBE]);
	assert.equal(calls.at(-3)?.args.at(-1), "/opt/pstack/sandbox/agent-dir.sh", "nothing ran in the container between its setup and the probe");
	assert.deepEqual(calls.at(-2)?.args.slice(-3), ["mkdir", "-p", "/work/.pstack/sessions"], "the setup ends with the sessions folder");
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

test("the status names only the allowed tools that run on the host, not those refused in an isolated session", async () => {
	const w = world();
	const config = { ...DEFAULT_WORKFLOW, orchestratorAllowTools: ["mcp_search", "edit", "write", "powershell"] };
	const chosen = await chooseSandbox({ ...w, config, deps: deps(), run: engine([]) });
	assert.equal(chosen.status, "isolated: docker (outside: mcp_search)");
	assert.equal(chosen.sandbox.status(), "isolated: docker (outside: mcp_search)");
});

test("chooseSandbox falls back with 'not isolated: probe found <what>'", async () => {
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
		const name = valuesOf((calls.find((c) => c.args[0] === "run") as Call).args, "--name")[0];
		const removed = calls.findIndex((c) => c.args[0] === "rm" && c.args.includes(name));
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
		() => paused.sessionExists(),
		() => paused.removeSession(),
	];
	for (const call of calls) await assert.rejects(call(), (error: Error) => error instanceof SandboxPaused && error.message === why);
	assert.throws(() => paused.toSandboxPath(), SandboxPaused);
	assert.throws(() => paused.sessionFile(), SandboxPaused);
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

test("reapDeadContainers removes only dead sessions' containers and their host folders, never a volume", async () => {
	const w = world();
	const hash = repoHash(w.mainRoot);
	const pstack = join(w.home, ".pi", "agent", "pstack");
	// All three name forms: <pid>-<generation>-<random> now, and the older <pid>-<generation> and <pid>.
	const own = `pstack-${hash}-${process.pid}-1-0a1b2c3d`;
	const live = `pstack-${hash}-111-1-0a1b2c3d`;
	const dead = `pstack-${hash}-222-2-deadbeef`;
	const genDead = `pstack-${hash}-444-2`;
	const oldDead = `pstack-${hash}-333`;
	for (const name of [own, live, dead]) for (const kind of ["outbox", "briefs"]) mkdirSync(join(pstack, kind, name), { recursive: true });
	const listing = [own, live, dead, genDead, oldDead, `pstack-ffffffffffff-222-1`, `pstack-${hash}-abc`, `pstack-${hash}-555-1-XYZ`, ""].join("\n");
	const calls: Call[] = [];
	const run: ExecLike = async (file, args) => {
		calls.push({ file, args });
		if (args[0] === "ps") return { code: 0, stdout: listing };
		return { code: 0, stdout: "" };
	};
	const removed = await reapDeadContainers({ enginePath: "/usr/bin/docker", home: w.home, mainRoot: w.mainRoot, run, alive: (pid) => pid === 111 });
	assert.deepEqual(removed, [dead, genDead, oldDead]);
	assert.deepEqual(calls.map((c) => c.args), [
		["ps", "-a", "--filter", `name=^pstack-${hash}-`, "--format", "{{.Names}}"],
		["rm", "-f", dead],
		["rm", "-f", genDead],
		["rm", "-f", oldDead],
	]);
	// Volumes hold cut-off runs' work, to be continued: the reaper never names one.
	for (const call of calls) assert.ok(!call.args.some((a) => a === "-v" || a === "--volumes" || a === "volume" || /^-[a-z]*v/.test(a)), call.args.join(" "));
	assert.ok(!existsSync(join(pstack, "outbox", dead)) && !existsSync(join(pstack, "briefs", dead)));
	for (const name of [own, live]) assert.ok(existsSync(join(pstack, "outbox", name)) && existsSync(join(pstack, "briefs", name)), `${name} keeps its folders`);

	// Failures are logged and never thrown.
	const log: string[] = [];
	const failing: ExecLike = async (_file, args) => (args[0] === "ps" ? { code: 0, stdout: `${dead}\n` } : { code: 1, stdout: "", stderr: "permission denied" });
	assert.deepEqual(await reapDeadContainers({ enginePath: "docker", home: w.home, mainRoot: w.mainRoot, run: failing, alive: () => false, log: (line) => log.push(line) }), []);
	await reapDeadContainers({ enginePath: "docker", home: w.home, mainRoot: w.mainRoot, run: async () => ({ code: 1, stdout: "", stderr: "error during connect" }), log: (line) => log.push(line) });
	await reapDeadContainers({ enginePath: "docker", home: w.home, mainRoot: w.mainRoot, run: async () => Promise.reject(new Error("spawn docker ENOENT")), log: (line) => log.push(line) });
	assert.deepEqual(log, [
		`pstack could not remove the old container ${dead}: permission denied`,
		"pstack could not list old containers: error during connect",
		"pstack could not clear old containers: spawn docker ENOENT",
	]);
});

test("the reaper never touches this process's containers, in any name form, even when its pid reads as dead", async () => {
	const w = world();
	const hash = repoHash(w.mainRoot);
	const pstack = join(w.home, ".pi", "agent", "pstack");
	const own = [`pstack-${hash}-${process.pid}`, `pstack-${hash}-${process.pid}-1`, `pstack-${hash}-${process.pid}-2-0a1b2c3d`];
	for (const name of own) mkdirSync(join(pstack, "outbox", name), { recursive: true });
	const calls: string[] = [];
	const run: ExecLike = async (_file, args) => (calls.push(args.join(" ")), args[0] === "ps" ? { code: 0, stdout: own.join("\n") } : { code: 0, stdout: "" });
	// An older core may still use one after a /reload; liveness is not even asked.
	const removed = await reapDeadContainers({ enginePath: "docker", home: w.home, mainRoot: w.mainRoot, run, alive: () => false });
	assert.deepEqual(removed, []);
	assert.equal(calls.length, 1, "only the listing");
	for (const name of own) assert.ok(existsSync(join(pstack, "outbox", name)), `${name} keeps its folder`);
	// Nor at a session's first choice.
	const chooseCalls: Call[] = [];
	const engineWithOwn = engine(chooseCalls);
	const listing: ExecLike = async (file, args, timeoutMs, opts) => (args[0] === "ps" ? { code: 0, stdout: own.join("\n") } : engineWithOwn(file, args, timeoutMs, opts));
	await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: listing, generation: 1, alive: () => false });
	assert.ok(!chooseCalls.some((c) => c.args[0] === "rm" && own.includes(c.args[2])));
});

test("a folder the reaper cannot remove is logged, and the next container is still reaped", async () => {
	const w = world();
	const hash = repoHash(w.mainRoot);
	const first = `pstack-${hash}-222-1-aaaaaaaa`;
	const second = `pstack-${hash}-333-1-bbbbbbbb`;
	const calls: string[] = [];
	const log: string[] = [];
	const run: ExecLike = async (_file, args) => (calls.push(args.join(" ")), args[0] === "ps" ? { code: 0, stdout: `${first}\n${second}\n` } : { code: 0, stdout: "" });
	const removedDirs: string[] = [];
	const removeDir = (dir: string) => {
		if (dir.includes(first)) throw new Error("EBUSY: resource busy or locked");
		removedDirs.push(dir);
	};
	assert.deepEqual(await reapDeadContainers({ enginePath: "docker", home: w.home, mainRoot: w.mainRoot, run, alive: () => false, log: (line) => log.push(line), removeDir }), [first, second]);
	assert.deepEqual(calls.slice(1), [`rm -f ${first}`, `rm -f ${second}`]);
	const pstack = join(w.home, ".pi", "agent", "pstack");
	assert.deepEqual(removedDirs, [join(pstack, "outbox", second), join(pstack, "briefs", second)]);
	assert.deepEqual(log, [
		`pstack could not remove ${join(pstack, "outbox", first)}: EBUSY: resource busy or locked`,
		`pstack could not remove ${join(pstack, "briefs", first)}: EBUSY: resource busy or locked`,
	]);
});

test("two choices with the same pid and generation, in two cores, get different containers", async () => {
	const w = world();
	const names: string[] = [];
	for (let core = 0; core < 2; core++) {
		const calls: Call[] = [];
		await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls), generation: 1, alive: () => true });
		names.push(valuesOf((calls.find((c) => c.args[0] === "run") as Call).args, "--name")[0]);
	}
	for (const name of names) assert.match(name, new RegExp(`^pstack-${repoHash(w.mainRoot)}-${process.pid}-1-[0-9a-f]{8}$`));
	assert.notEqual(names[0], names[1]);
});

test("the session's first choice clears dead sessions' containers before it builds; a later one does not", async () => {
	for (const generation of [1, 2]) {
		const w = world();
		const calls: Call[] = [];
		await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls), generation, alive: () => true });
		const ps = calls.findIndex((c) => c.args[0] === "ps");
		if (generation === 1) assert.ok(ps >= 0 && ps < calls.findIndex((c) => c.args[0] === "build"), "listed before the image build");
		else assert.equal(ps, -1);
	}
});

test("the probe gets the host's tcp:// engine addresses, and nothing else by that name", async () => {
	const saved = { DOCKER_HOST: process.env.DOCKER_HOST, CONTAINER_HOST: process.env.CONTAINER_HOST, PSTACK_ENGINE_TCP: process.env.PSTACK_ENGINE_TCP };
	const probeEnv = async (): Promise<Record<string, string>> => {
		const calls: Call[] = [];
		await chooseSandbox({ ...world(), config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls) });
		return calls.find((c) => c.args.includes(PROBE))?.env as Record<string, string>;
	};
	try {
		process.env.DOCKER_HOST = "tcp://10.0.0.5:2376";
		process.env.CONTAINER_HOST = "tcp://build-host:2375";
		assert.equal((await probeEnv()).PSTACK_ENGINE_TCP, "tcp://10.0.0.5:2376 tcp://build-host:2375");
		// A socket path is not reachable from the container; a value of the host's own by the probe's name never goes in.
		process.env.DOCKER_HOST = "unix:///var/run/docker.sock";
		delete process.env.CONTAINER_HOST;
		process.env.PSTACK_ENGINE_TCP = "tcp://planted:1";
		assert.equal((await probeEnv()).PSTACK_ENGINE_TCP, undefined);
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("a linked worktree session gets /session, and pstack's own files read at /opt/pstack", async () => {
	const w = world();
	const session = join(w.mainRoot, "..", "repo-feature");
	mkdirSync(session);
	const calls: Call[] = [];
	const chosen = await chooseSandbox({ ...w, sessionRoot: session, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls) });
	const mounts = valuesOf((calls.find((c) => c.args[0] === "run") as Call).args, "--mount");
	assert.ok(mounts.includes(`type=bind,src=${session},dst=/session,readonly`), mounts.join("\n"));
	const sandbox = chosen.sandbox as ContainerSandbox;
	assert.equal(sandbox.toSandboxPath(join(w.pkgDir, "skills", "orchestrate", "SKILL.md")), "/opt/pstack/skills/orchestrate/SKILL.md");
	assert.equal(sandbox.toSandboxPath(join(w.home, ".pi", "agent", "npm", "node_modules", "pi-tuck", "README.md")), "/opt/pi-agent/npm/node_modules/pi-tuck/README.md");
	const beside = join(w.pkgDir, "..", "secret.txt");
	assert.throws(() => sandbox.toSandboxPath(beside), { message: `${beside} is outside the sandbox` });
	assert.throws(() => sandbox.toSandboxPath(join(w.home, ".pi", "agent", "auth.json")), /is outside the sandbox/);

	// A session in the main checkout mounts no /session.
	const plain: Call[] = [];
	await chooseSandbox({ ...world(), config: DEFAULT_WORKFLOW, deps: deps(), run: engine(plain) });
	const w2 = world();
	await chooseSandbox({ ...w2, sessionRoot: w2.mainRoot, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(plain) });
	for (const run of plain.filter((c) => c.args[0] === "run")) assert.ok(!valuesOf(run.args, "--mount").some((m) => m.includes("dst=/session")));
});

async function readOnlyMounts(w: ReturnType<typeof world>): Promise<string[]> {
	const calls: Call[] = [];
	await chooseSandbox({ ...w, config: DEFAULT_WORKFLOW, deps: deps(), run: engine(calls) });
	const run = calls.find((c) => c.args[0] === "run") as Call;
	return valuesOf(run.args, "--mount").filter((m) => m.endsWith(",readonly"));
}

test("the container mounts the user's skills folders read-only at fixed paths", async () => {
	const w = world();
	mkdirSync(join(w.home, ".pi", "agent", "skills", "mine"), { recursive: true });
	mkdirSync(join(w.home, ".agents", "skills"), { recursive: true });
	const mounts = await readOnlyMounts(w);
	assert.ok(mounts.includes(`type=bind,src=${join(w.home, ".pi", "agent", "skills")},dst=/opt/pstack/user-skills/pi-agent,readonly`), mounts.join("\n"));
	assert.ok(mounts.includes(`type=bind,src=${join(w.home, ".agents", "skills")},dst=/opt/pstack/user-skills/agents,readonly`), mounts.join("\n"));
});

test("a missing skills folder is not mounted", async () => {
	const w = world();
	mkdirSync(join(w.home, ".agents", "skills"), { recursive: true });
	const mounts = await readOnlyMounts(w);
	assert.ok(mounts.some((m) => m.endsWith("dst=/opt/pstack/user-skills/agents,readonly")));
	assert.ok(!mounts.some((m) => m.includes("user-skills/pi-agent")), mounts.join("\n"));
	assert.ok(!mounts.some((m) => m.includes(join(w.home, ".pi", "agent", "skills"))));
});

test("package skills are not mounted: they come from the image", async () => {
	const w = world();
	mkdirSync(join(w.home, ".pi", "agent", "npm", "node_modules", "pi-tuck", "skills"), { recursive: true });
	const mounts = await readOnlyMounts(w);
	assert.deepEqual(mounts.filter((m) => m.includes("user-skills")), []);
	assert.ok(!mounts.some((m) => m.includes("pi-tuck")), mounts.join("\n"));
});
