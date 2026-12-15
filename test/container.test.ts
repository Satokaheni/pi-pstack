import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CAPS } from "../sandbox/export-files.mjs";
import { type ContainerConfig, ContainerSandbox, DENIED_PATHS, execArgs, imageDirs, OUTBOX_UMASK, openUmask, rawEntries, repoHash, runArgs, sandboxEnv, sandboxStartPoint } from "../extensions/pstack/container.ts";
import { type ExecLike, defaultExec } from "../extensions/pstack/engine.ts";
import { type SpawnOptions, SubagentManager } from "../extensions/pstack/runner.ts";
import type { ToolOutput } from "../extensions/pstack/mechanics.ts";
import { type PiLaunch, type Sandbox, SandboxPaused } from "../extensions/pstack/sandbox.ts";
import { epicDir } from "../extensions/pstack/store.ts";

// A container start creates the bind sources under it, so it is a fresh folder, removed at the end.
const home = mkdtempSync(join(tmpdir(), "home-x-"));
after(() => rmSync(home, { recursive: true, force: true }));
const config = (over: Partial<ContainerConfig> = {}): ContainerConfig => ({
	engine: "docker",
	enginePath: "/usr/bin/docker",
	image: "pstack-agent:abc",
	name: "pstack-0123456789ab-42",
	repoHash: "0123456789ab",
	mainRoot: join(home, "code", "repo"),
	outbox: join(home, ".pi", "agent", "pstack", "outbox", "0123456789ab"),
	briefs: join(home, ".pi", "agent", "pstack", "briefs", "pstack-0123456789ab-42"),
	readOnly: [{ host: join(home, ".pi", "agent", "pstack", "agents"), sandbox: "/roles/user" }],
	keys: { ANTHROPIC_API_KEY: "sk-ant-secret-value" },
	outside: [],
	...over,
});

interface Call {
	file: string;
	args: string[];
	timeoutMs: number;
	env?: Record<string, string>;
}
type Reply = { code: number | null; stdout: string; stderr?: string; timedOut?: boolean };

function fakeRun(reply: (call: Call) => Reply, calls: Call[]): ExecLike {
	return async (file, args, timeoutMs, opts) => {
		const call = { file, args, timeoutMs, env: opts?.env };
		calls.push(call);
		return reply(call);
	};
}

// A container that is already running: the inspect answers "true" and is not recorded.
const running = (reply: (call: Call) => Reply, calls: Call[]): ExecLike =>
	fakeRun((call) => {
		if (call.args[1] === "inspect") return { code: 0, stdout: "true\n" };
		calls.push(call);
		return reply(call);
	}, []);

// The value following each occurrence of `flag`.
const valuesOf = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

test("a container sandbox says which image it runs, and the tag cannot be set", () => {
	const sandbox = new ContainerSandbox(config({ image: "pstack-agent:0123456789ab" }), running(() => ({ code: 0, stdout: "" }), []));
	assert.equal(sandbox.image, "pstack-agent:0123456789ab");
	assert.throws(() => {
		(sandbox as unknown as { image: string }).image = "pstack-agent:other";
	}, TypeError);
	assert.equal(sandbox.image, "pstack-agent:0123456789ab");
});

test("runArgs carries every required flag and no forbidden one", () => {
	const args = runArgs(config());
	const joined = args.join(" ");
	// --pull=never: the image is the one ensureImage built or checked, never one a registry hands back by that name.
	assert.deepEqual(args.slice(0, 5), ["run", "--pull=never", "-d", "--name", "pstack-0123456789ab-42"]);
	for (const flag of ["--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only"]) {
		assert.ok(joined.includes(flag), flag);
	}
	// With no mode, docker gives /home/agent the image folder's mode and root as its owner, so uid 1000 cannot write there.
	assert.deepEqual(valuesOf(args, "--tmpfs"), ["/tmp", "/home/agent:mode=1777"]);
	const mounts = valuesOf(args, "--mount");
	assert.ok(mounts.includes("type=volume,src=pstack-cache,dst=/cache"));
	assert.ok(mounts.includes("type=volume,src=pstack-repo-0123456789ab,dst=/work"));
	assert.ok(mounts.includes(`type=bind,src=${config().mainRoot},dst=/src,readonly`));
	assert.ok(mounts.includes(`type=bind,src=${config().outbox},dst=/outbox`));
	assert.ok(mounts.includes(`type=bind,src=${config().briefs},dst=/briefs,readonly`), "the container cannot write the folder the host writes briefs into");
	assert.ok(mounts.includes(`type=bind,src=${config().readOnly[0].host},dst=/roles/user,readonly`));
	assert.deepEqual(valuesOf(args, "-e"), [
		"HOME=/home/agent",
		"npm_config_cache=/cache/npm",
		"PIP_CACHE_DIR=/cache/pip",
		"BUN_INSTALL_CACHE_DIR=/cache/bun",
		"PSTACK_IN_SANDBOX=1",
		"PI_CODING_AGENT_DIR=/home/agent/pi-agent",
		// The second layer of git guards, pstack's own values: no prompt, no ssh, no credential helper, no askpass.
		"GIT_TERMINAL_PROMPT=0",
		"GIT_SSH_COMMAND=false",
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=credential.helper",
		"GIT_CONFIG_VALUE_0=",
		"GIT_CONFIG_KEY_1=core.askPass",
		"GIT_CONFIG_VALUE_1=",
	]);
	assert.deepEqual(args.slice(-3), ["pstack-agent:abc", "sleep", "infinity"]);
	for (const forbidden of ["--privileged", "--network", "docker.sock", "podman.sock"]) {
		assert.ok(!args.some((a) => a.includes(forbidden)), forbidden);
	}
});

test("mounts survive a Windows path with a drive colon and a space", () => {
	const mainRoot = "C:\\Users\\a b\\repo";
	const args = runArgs(config({ mainRoot }));
	const holding = args.filter((a) => a.includes(mainRoot));
	assert.deepEqual(holding, [`type=bind,src=${mainRoot},dst=/src,readonly`]);
	assert.equal(args[args.indexOf(holding[0]) - 1], "--mount");
});

test("a mount source with a comma or a quote is refused", () => {
	for (const mainRoot of [join(home, "a,b"), join(home, 'a"b')]) {
		assert.throws(() => runArgs(config({ mainRoot })), { message: `${mainRoot} contains a comma or quote, which a container mount can't carry` });
	}
	const outbox = join(home, "out,box");
	assert.throws(() => runArgs(config({ outbox })), { message: `${outbox} contains a comma or quote, which a container mount can't carry` });
	const briefs = join(home, 'brie"fs');
	assert.throws(() => runArgs(config({ briefs })), { message: `${briefs} contains a comma or quote, which a container mount can't carry` });
});

test("no mount reaches the home folder except the listed ones", () => {
	const c = config();
	const args = runArgs(c);
	const listed = [c.mainRoot, c.outbox, c.briefs, ...c.readOnly.map((r) => r.host)];
	const binds = valuesOf(args, "--mount").filter((m) => m.startsWith("type=bind,"));
	assert.deepEqual(binds.map((m) => /src=([^,]*)/.exec(m)?.[1]), listed);
	assert.ok(!args.some((a) => a.includes(home) && !valuesOf(args, "--mount").includes(a)), "home only appears in a listed mount");
	assert.ok(!args.some((a) => a === "-v" || a === "--volume"), "no -v shorthand that could bind a host path");
});

test("sandboxEnv passes PSTACK_ names and the keys only", () => {
	const env = sandboxEnv(
		{
			PSTACK_DEPTH: "1",
			PSTACK_SUBAGENT_MODEL: "anthropic/claude-haiku-4-5:off",
			GH_TOKEN: "ghp_x",
			SSH_AUTH_SOCK: "/tmp/ssh",
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
			XDG_RUNTIME_DIR: "/run/user/1000",
			PATH: "/usr/bin",
			ANTHROPIC_API_KEY: "host-env-key",
		},
		{ ANTHROPIC_API_KEY: "auth-key", OPENAI_API_KEY: "openai-key", GITHUB_TOKEN: "ghp_y" },
	);
	assert.deepEqual(env, {
		PSTACK_DEPTH: "1",
		PSTACK_SUBAGENT_MODEL: "anthropic/claude-haiku-4-5:off",
		PSTACK_IN_SANDBOX: "1",
		ANTHROPIC_API_KEY: "auth-key",
		OPENAI_API_KEY: "openai-key",
	});
});

test("execArgs names the environment but never carries a value", () => {
	const c = config();
	const env = sandboxEnv({ PSTACK_DEPTH: "1" }, c.keys);
	const args = execArgs(c, { dir: "/work/trees/a", env, interactive: true }, ["pi", "--mode", "json"]);
	assert.deepEqual(args, ["exec", "-i", "-w", "/work/trees/a", "-e", "PSTACK_DEPTH", "-e", "PSTACK_IN_SANDBOX", "-e", "ANTHROPIC_API_KEY", c.name, "pi", "--mode", "json"]);
	assert.deepEqual(execArgs(c, { dir: "/src", env: {}, interactive: false }, ["ls"]), ["exec", "-w", "/src", c.name, "ls"]);
});

test("runCommand execs bash -c in the tree through run-agent.sh and kills the group on timeout", async () => {
	const calls: Call[] = [];
	const run = running((call) => (call.args.includes("bash") ? { code: null, stdout: "partial out\n", stderr: "partial err\n", timedOut: true } : { code: 0, stdout: "" }), calls);
	const sandbox = new ContainerSandbox(config(), run);
	const result = await sandbox.runCommand("npm test", "/work/trees/story-1", 5000);
	assert.deepEqual(result, { code: null, output: "partial out\npartial err\n", timedOut: true });

	assert.equal(calls.length, 2);
	const [cmd, stop] = calls;
	assert.equal(cmd.file, "/usr/bin/docker");
	assert.equal(cmd.timeoutMs, 5000);
	const runId = cmd.args[cmd.args.indexOf("/opt/pstack/sandbox/run-agent.sh") + 1];
	assert.match(runId, /^[A-Za-z0-9._-]+$/);
	assert.deepEqual(cmd.args.slice(0, 3), ["exec", "-w", "/work/trees/story-1"]);
	assert.deepEqual(cmd.args.slice(-6), ["pstack-0123456789ab-42", "/opt/pstack/sandbox/run-agent.sh", runId, "bash", "-c", "npm test"]);
	assert.equal(stop.file, "/usr/bin/docker");
	assert.deepEqual(stop.args, ["exec", "pstack-0123456789ab-42", "/opt/pstack/sandbox/stop-agent.sh", runId]);

	// Each call gets its own run id, and a finished command stops nothing.
	calls.length = 0;
	const ok = new ContainerSandbox(config(), running(() => ({ code: 3, stdout: "out", stderr: "err" }), calls));
	assert.deepEqual(await ok.runCommand("false", "/work/trees/story-1", 5000), { code: 3, output: "outerr", timedOut: false });
	assert.deepEqual(await ok.runCommand("false", "/work/trees/story-1", 5000), { code: 3, output: "outerr", timedOut: false });
	assert.equal(calls.length, 2);
	const ids = calls.map((c) => c.args[c.args.indexOf("/opt/pstack/sandbox/run-agent.sh") + 1]);
	assert.notEqual(ids[0], ids[1]);
});

test("test commands get no API keys, only the PSTACK_ names", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config({ keys: { ANTHROPIC_API_KEY: "sk-ant-secret-value", OPENAI_API_KEY: "sk-openai-secret" } }), running(() => ({ code: 0, stdout: "" }), calls));
	await sandbox.runCommand("echo hi", "/src", 1000);
	const [call] = calls;
	for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
		assert.ok(!call.args.includes(name), name);
		assert.equal(call.env?.[name], undefined, name);
	}
	for (const secret of ["sk-ant-secret-value", "sk-openai-secret"]) {
		assert.ok(!call.args.some((a) => a.includes(secret)), secret);
		assert.ok(!Object.values(call.env ?? {}).includes(secret), secret);
	}
	assert.equal(call.env?.PSTACK_IN_SANDBOX, "1");
	assert.ok(call.args.includes("PSTACK_IN_SANDBOX"));
});

test("git execs git in the tree with safe.directory, and reports a failure", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), running((call) => (call.args.includes("status") ? { code: 0, stdout: " M a.ts\n", stderr: "" } : { code: 128, stdout: "", stderr: "fatal: bad\n" }), calls));
	assert.deepEqual(await sandbox.git(["status", "--porcelain"], "/work/trees/a"), { stdout: " M a.ts\n", stderr: "" });
	assert.deepEqual(calls[0].args, ["exec", "-w", "/work/trees/a", "pstack-0123456789ab-42", "git", "-c", "safe.directory=*", "status", "--porcelain"]);
	const failed = await sandbox.git(["rev-parse", "nope"], "/work/trees/a");
	assert.equal(failed.stderr, "fatal: bad\n");
	assert.ok(failed.error instanceof Error);
});

test("toSandboxPath maps the checkout and read-only mounts and refuses the rest", () => {
	const c = config();
	const sandbox = new ContainerSandbox(c, fakeRun(() => ({ code: 0, stdout: "" }), []));
	assert.equal(sandbox.toSandboxPath(c.mainRoot), "/src");
	assert.equal(sandbox.toSandboxPath(join(c.mainRoot, "src", "a.ts")), "/src/src/a.ts");
	assert.equal(sandbox.toSandboxPath(join(c.readOnly[0].host, "mine.md")), "/roles/user/mine.md");
	for (const outside of [join(home, ".claude", ".env"), join(home, "code", "repo-other", "x"), join(c.mainRoot, "..", "secret")]) {
		assert.throws(() => sandbox.toSandboxPath(outside), { message: `${outside} is outside the sandbox` });
	}
});

test("a session in a linked worktree gets it read-only at /session, and its paths map there before the main checkout's", () => {
	// A linked worktree inside the main checkout, as .worktrees/<name> often is.
	const session = join(config().mainRoot, ".worktrees", "feature");
	const c = config({ session });
	assert.ok(valuesOf(runArgs(c), "--mount").includes(`type=bind,src=${session},dst=/session,readonly`));
	assert.ok(!valuesOf(runArgs(config()), "--mount").some((m) => m.includes("dst=/session")), "no /session for a session in the main checkout");
	const odd = join(home, "wt,1");
	assert.throws(() => runArgs(config({ session: odd })), { message: `${odd} contains a comma or quote, which a container mount can't carry` });
	const sandbox = new ContainerSandbox(c, fakeRun(() => ({ code: 0, stdout: "" }), []));
	assert.equal(sandbox.toSandboxPath(session), "/session");
	assert.equal(sandbox.toSandboxPath(join(session, "src", "a.ts")), "/session/src/a.ts");
	assert.equal(sandbox.toSandboxPath(join(c.mainRoot, "src", "a.ts")), "/src/src/a.ts");
	assert.equal(sandbox.workRoot, "/session");
	assert.equal(new ContainerSandbox(config(), fakeRun(() => ({ code: 0, stdout: "" }), [])).workRoot, "/src");
});

test("toSandboxPath maps pstack's own files and Pi's npm packages to their copies in the image, and nothing else beside them", () => {
	const pkgDir = join(home, "tools", "pi-pstack");
	const agentDir = join(home, ".pi", "agent");
	const sandbox = new ContainerSandbox(config({ inImage: imageDirs(pkgDir, agentDir) }), fakeRun(() => ({ code: 0, stdout: "" }), []));
	assert.equal(sandbox.toSandboxPath(join(pkgDir, "skills", "orchestrate", "SKILL.md")), "/opt/pstack/skills/orchestrate/SKILL.md");
	assert.equal(sandbox.toSandboxPath(join(agentDir, "npm", "node_modules", "pi-tuck", "SKILL.md")), "/opt/pi-agent/npm/node_modules/pi-tuck/SKILL.md");
	for (const outside of [join(home, "tools", "other", "x"), join(home, "tools", "pi-pstack-old", "x"), join(agentDir, "auth.json"), join(agentDir, "git", "x")]) {
		assert.throws(() => sandbox.toSandboxPath(outside), { message: `${outside} is outside the sandbox` });
	}
	// pstack checked out as the repo itself reads as the checkout: /src holds its live files.
	const own = new ContainerSandbox(config({ inImage: imageDirs(config().mainRoot, agentDir) }), fakeRun(() => ({ code: 0, stdout: "" }), []));
	assert.equal(own.toSandboxPath(join(config().mainRoot, "skills", "orchestrate", "SKILL.md")), "/src/skills/orchestrate/SKILL.md");
});

test("status names the engine, and the tools that run outside", () => {
	assert.equal(new ContainerSandbox(config(), defaultExec).status(), "isolated: docker");
	assert.equal(new ContainerSandbox(config({ engine: "podman", outside: ["mcp_a", "mcp_b"] }), defaultExec).status(), "isolated: podman (outside: mcp_a, mcp_b)");
	assert.equal(new ContainerSandbox(config(), defaultExec).mode, "container");
});

const inspect = ["container", "inspect", "-f", "{{.State.Running}}", "pstack-0123456789ab-42"];
const setup = ["exec", "pstack-0123456789ab-42", "/opt/pstack/sandbox/agent-dir.sh"];
const sessionsDir = ["exec", "pstack-0123456789ab-42", "mkdir", "-p", "/work/.pstack/sessions"];

test("ensureStarted leaves a running container alone, replaces a stopped one, and starts a missing one", async () => {
	const scenario = async (state: Reply) => {
		const calls: Call[] = [];
		await new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? state : { code: 0, stdout: "id\n" }), calls)).ensureStarted();
		assert.ok(calls.every((c) => c.file === "/usr/bin/docker"));
		return calls.map((c) => c.args);
	};
	assert.deepEqual(await scenario({ code: 0, stdout: "true\n" }), [inspect]);
	assert.deepEqual(await scenario({ code: 0, stdout: "false\n" }), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config()), setup, sessionsDir]);
	assert.deepEqual(await scenario({ code: 1, stdout: "", stderr: "Error: No such container" }), [inspect, runArgs(config()), setup, sessionsDir]);
});

test("ensureStarted shares one check between concurrent calls, trusts it for 10 s, then checks again", async () => {
	let clock = 1_000;
	let state = "true\n";
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? { code: 0, stdout: state } : { code: 0, stdout: "id\n" }), calls), () => clock);
	await Promise.all([sandbox.ensureStarted(), sandbox.ensureStarted()]);
	assert.deepEqual(calls.map((c) => c.args), [inspect]);

	clock += 9_999;
	await sandbox.ensureStarted();
	assert.equal(calls.length, 1, "no new inspect within 10 s");

	// The engine restarted meanwhile and the container stopped: the next check after 10 s recreates it.
	clock += 1;
	state = "false\n";
	await sandbox.ensureStarted();
	assert.deepEqual(calls.slice(1).map((c) => c.args), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config()), setup, sessionsDir]);
});

test("runCommand and git check the container first; a container that cannot start throws SandboxPaused, and the sandbox stays lost", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? DOWN : { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" }), calls));
	assert.equal(sandbox.lost, false);
	await assert.rejects(sandbox.runCommand("npm test", "/work/trees/a", 1000), (error: Error) => error instanceof SandboxPaused && /Cannot connect to the Docker daemon/.test(error.message));
	assert.equal(sandbox.lost, true);
	const before = calls.length;
	await assert.rejects(sandbox.git(["status"], "/work/trees/a"), SandboxPaused);
	assert.equal(calls.length, before, "a lost sandbox makes no engine call");
	assert.ok(!calls.some((c) => c.args[0] === "exec"), "nothing is exec'd into a container that is not there");
});

const DOWN: Reply = { code: 1, stdout: "", stderr: "error during connect: Get \"http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/containers/json\": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.\n" };

/**
 * A container that ran at the start. `exec` answers each command; after that, `alive` decides what the confirming inspect
 * says. Records every call but the first (start-up) inspect.
 */
function confirmed(exec: (call: Call) => Reply | "throw", alive: () => boolean, calls: Call[]): ExecLike {
	let started = false;
	return async (file, args, timeoutMs, opts) => {
		const call = { file, args, timeoutMs, env: opts?.env };
		if (args[1] === "inspect" && !started) {
			started = true;
			return { code: 0, stdout: "true\n" };
		}
		calls.push(call);
		if (args[1] === "inspect") return alive() ? { code: 0, stdout: "true\n" } : DOWN;
		const reply = exec(call);
		if (reply === "throw") throw new Error("spawn docker ENOENT");
		return reply;
	};
}

test("a failed exec while the inspect also fails means the engine is gone: the sandbox is lost", async () => {
	const lostBy = async (reply: Reply | "throw") => {
		const calls: Call[] = [];
		const sandbox = new ContainerSandbox(config(), confirmed(() => reply, () => false, calls));
		let message = "";
		await assert.rejects(sandbox.runCommand("npm test", "/work/trees/a", 1000), (error: Error) => ((message = error.message), error instanceof SandboxPaused));
		return { lost: sandbox.lost, calls, message };
	};
	// The reason is the inspect's, not whatever the command printed before the engine went.
	const printed = await lostBy({ code: 1, stdout: "3 passing\n", stderr: "" });
	assert.match(printed.message, /^the docker engine stopped answering \(error during connect: /);
	assert.doesNotMatch(printed.message, /passing/);
	// Docker's real failure when its engine is down: exit 1, "error during connect".
	const down = await lostBy(DOWN);
	assert.equal(down.lost, true);
	assert.deepEqual(down.calls.map((c) => c.args.slice(0, 2)), [["exec", "-w"], ["container", "inspect"]], "the failure is confirmed by a fresh inspect");
	assert.equal((await lostBy({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n" })).lost, true);
	assert.equal((await lostBy({ code: null, stdout: "" })).lost, true);
	assert.equal((await lostBy("throw")).lost, true, "a spawn error marks it lost without an inspect");
});

test("a failed exec while the container still runs is the command's own result, whatever its code", async () => {
	for (const reply of [{ code: 1, stdout: "1 failing\n" }, { code: 125, stdout: "my script exits 125\n" }]) {
		const calls: Call[] = [];
		const sandbox = new ContainerSandbox(config(), confirmed(() => reply, () => true, calls));
		assert.deepEqual(await sandbox.runCommand("npm test", "/work/trees/a", 1000), { code: reply.code, output: reply.stdout, timedOut: false });
		assert.equal(sandbox.lost, false);
		assert.deepEqual(calls.map((c) => c.args[1]), ["-w", "inspect"], "confirmed by an inspect that says true");
	}
	// The engine client got no exit code but the container runs: the command's processes are stopped before returning.
	const calls: Call[] = [];
	let reply: Reply = { code: null, stdout: "" };
	const sandbox = new ContainerSandbox(config(), confirmed(() => reply, () => true, calls));
	assert.deepEqual(await sandbox.runCommand("npm test", "/work/trees/a", 1000), { code: null, output: "", timedOut: false });
	const runId = calls[0].args[calls[0].args.indexOf("/opt/pstack/sandbox/run-agent.sh") + 1];
	assert.deepEqual(calls.at(-1)?.args, ["exec", "pstack-0123456789ab-42", "/opt/pstack/sandbox/stop-agent.sh", runId], "stops the same run");
	reply = { code: null, stdout: "", timedOut: true };
	assert.equal((await sandbox.runCommand("npm test", "/work/trees/a", 1000)).timedOut, true);
	assert.equal(sandbox.lost, false);
});

test("image and container names that could read as a flag or carry a separator are refused", () => {
	for (const image of ["--privileged", "img name", "img;rm", ""]) {
		assert.throws(() => runArgs(config({ image })), { message: `${image} is not a valid image or container name` });
	}
	for (const name of ["-it", "a,b", "a b"]) {
		assert.throws(() => runArgs(config({ name })), { message: `${name} is not a valid image or container name` });
		assert.throws(() => execArgs(config({ name }), { dir: "/src", env: {}, interactive: false }, ["ls"]), { message: `${name} is not a valid image or container name` });
	}
	assert.doesNotThrow(() => runArgs(config({ image: "ghcr.io/org/pstack-agent:1.2@sha256:ab" })));
});

test("ensureStarted throws with the engine's output when run fails, and tries again next time", async () => {
	let runs = 0;
	const sandbox = new ContainerSandbox(
		config(),
		fakeRun((call) => {
			if (call.args[1] === "inspect") return { code: 1, stdout: "" };
			if (call.args[0] !== "run") return { code: 0, stdout: "" };
			runs++;
			return runs === 1 ? { code: 125, stdout: "", stderr: "Unable to find image 'pstack-agent:abc'\n" } : { code: 0, stdout: "id\n" };
		}, []),
	);
	await assert.rejects(sandbox.ensureStarted(), /Unable to find image 'pstack-agent:abc'/);
	await sandbox.ensureStarted();
	assert.equal(runs, 2);
});

test("ensureStarted creates the bind sources before run, since a mount of a missing folder fails", async () => {
	const s = scratch();
	try {
		const c = config({ briefs: s.briefs, outbox: join(s.dir, "outbox") });
		let seen: boolean[] = [];
		await new ContainerSandbox(
			c,
			fakeRun((call) => {
				if (call.args[1] === "inspect") return { code: 1, stdout: "" };
				if (call.args[0] === "run") seen = [existsSync(c.briefs), existsSync(c.outbox)];
				return { code: 0, stdout: "" };
			}, []),
		).ensureStarted();
		assert.deepEqual(seen, [true, true]);
	} finally {
		s.done();
	}
});

test("the folders that hold per-container outboxes and briefs are 0700, the outbox itself 0777, the briefs 0755", { skip: process.platform === "win32" }, async () => {
	const s = scratch();
	try {
		const pstack = join(s.dir, "pstack");
		const c = config({ briefs: join(pstack, "briefs", "c1"), outbox: join(pstack, "outbox", "c1") });
		const mode = (p: string) => lstatSync(p).mode & 0o777;
		// A host umask that would hide everything from uid 1000.
		const before = process.umask(0o077);
		try {
			await new ContainerSandbox(c, fakeRun((call) => (call.args[1] === "inspect" ? { code: 1, stdout: "" } : { code: 0, stdout: "" }), [])).ensureStarted();
		} finally {
			process.umask(before);
		}
		assert.equal(mode(join(pstack, "outbox")), 0o700);
		assert.equal(mode(join(pstack, "briefs")), 0o700);
		assert.equal(mode(c.outbox), 0o777);
		assert.equal(mode(c.briefs), 0o755);
		// A parent made earlier with a looser mode is tightened, and a later briefs folder keeps its mode.
		chmodSync(join(pstack, "briefs"), 0o755);
		rmSync(c.briefs, { recursive: true });
		const launched = await new ContainerSandbox(c, fakeRun((call) => (call.args[1] === "inspect" ? { code: 0, stdout: "true\n" } : { code: 0, stdout: "" }), []), Date.now, s.home).launchPi("r1", { "task.md": "t" }, "/work/trees/story-1", {}, piArgs("anthropic/claude-haiku-4-5"));
		launched.cleanup();
		assert.equal(mode(join(pstack, "briefs")), 0o700);
		assert.equal(mode(c.briefs), 0o755);
	} finally {
		s.done();
	}
});

test("shutdown removes the briefs folder, and a failure to remove it is ignored", async () => {
	const s = scratch();
	try {
		mkdirSync(join(s.briefs, "a1"), { recursive: true });
		writeFileSync(join(s.briefs, "a1", "task.md"), "t");
		await new ContainerSandbox(config({ briefs: s.briefs }), fakeRun(() => ({ code: 0, stdout: "" }), [])).shutdown();
		assert.ok(!existsSync(s.briefs));
		// A path no file system accepts: rmSync throws.
		await new ContainerSandbox(config({ briefs: join(s.dir, "bad\0name") }), fakeRun(() => ({ code: 0, stdout: "" }), [])).shutdown();
	} finally {
		s.done();
	}
});

test("shutdown removes the container and ignores one that is already gone", async () => {
	const calls: Call[] = [];
	await new ContainerSandbox(config(), fakeRun(() => ({ code: 0, stdout: "" }), calls)).shutdown();
	assert.deepEqual(calls.map((c) => c.args), [["rm", "-f", "pstack-0123456789ab-42"]]);
	await new ContainerSandbox(config(), fakeRun(() => ({ code: 1, stdout: "", stderr: "Error: no such container pstack-0123456789ab-42\n" }), [])).shutdown();
	await assert.rejects(new ContainerSandbox(config(), fakeRun(() => ({ code: 125, stdout: "", stderr: "permission denied\n" }), [])).shutdown(), /permission denied/);
});

test("after shutdown the sandbox starts nothing, and a start that was under way removes what it made", async () => {
	const calls: Call[] = [];
	const closed = new ContainerSandbox(config(), fakeRun(() => ({ code: 0, stdout: "" }), calls));
	await closed.shutdown();
	await assert.rejects(closed.ensureStarted(), { message: "the sandbox is shut down" });
	await assert.rejects(closed.runCommand("true", "/work", 1000), (error: Error) => error instanceof SandboxPaused && /the sandbox is shut down/.test(error.message));
	assert.equal(closed.lost, true);
	assert.deepEqual(calls.map((c) => c.args[0]), ["rm"], "no engine call after the shutdown");

	// Quit while `run` is still starting the container: once it answers, the container goes.
	const during: Call[] = [];
	let started!: () => void;
	const sandbox = new ContainerSandbox(
		config(),
		async (file, args, timeoutMs) => {
			during.push({ file, args, timeoutMs });
			if (args[1] === "inspect") return { code: 1, stdout: "", stderr: "no such container" };
			if (args[0] === "run") await new Promise<void>((resolve) => (started = resolve));
			return { code: 0, stdout: "" };
		},
	);
	const starting = sandbox.ensureStarted();
	for (let i = 0; i < 50 && !started; i++) await new Promise((resolve) => setImmediate(resolve));
	await sandbox.shutdown();
	started();
	await assert.rejects(starting, { message: "the sandbox is shut down" });
	assert.deepEqual(during.map((c) => c.args.slice(0, 2)), [["container", "inspect"], ["run", "--pull=never"], ["rm", "-f"], ["rm", "-f"]]);
	assert.ok(!during.some((c) => c.args.includes("/opt/pstack/sandbox/agent-dir.sh")), "no setup in a container that is going");
});

test("repoHash is the first 12 hex characters of sha256 of the real path", () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-hash-"));
	try {
		const expected = createHash("sha256").update(realpathSync(dir)).digest("hex").slice(0, 12);
		assert.equal(repoHash(dir), expected);
		assert.match(repoHash(dir), /^[0-9a-f]{12}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a container whose agent folder setup fails is removed, so the next start makes it again", async () => {
	const calls: Call[] = [];
	let setups = 0;
	const sandbox = new ContainerSandbox(
		config(),
		fakeRun((call) => {
			if (call.args[1] === "inspect") return { code: 1, stdout: "" };
			if (call.args.at(-1) === "/opt/pstack/sandbox/agent-dir.sh") return ++setups === 1 ? { code: 1, stdout: "", stderr: "cp: read-only\n" } : { code: 0, stdout: "" };
			return { code: 0, stdout: "id\n" };
		}, calls),
	);
	await assert.rejects(sandbox.ensureStarted(), { message: "Could not set up Pi's agent folder in container pstack-0123456789ab-42: cp: read-only" });
	assert.deepEqual(calls.map((c) => c.args), [inspect, runArgs(config()), setup, ["rm", "-f", "pstack-0123456789ab-42"]]);
	await sandbox.ensureStarted();
	assert.equal(setups, 2);
});

test("agent-dir.sh makes the agent folder runArgs points Pi at, from the image's", () => {
	const script = readFileSync(join(import.meta.dirname, "..", "sandbox", "agent-dir.sh"), "utf8");
	assert.match(script, /^src=\/opt\/pi-agent$/m);
	assert.match(script, /^dst=\/home\/agent\/pi-agent$/m);
	assert.ok(runArgs(config()).includes("PI_CODING_AGENT_DIR=/home/agent/pi-agent"));
	assert.match(readFileSync(join(import.meta.dirname, "..", "sandbox", "Containerfile"), "utf8"), /^ENV PI_CODING_AGENT_DIR=\/opt\/pi-agent$/m);
});

test("agent-dir.sh links Pi's skill folders to the user-skills mounts, only when they are there", () => {
	const script = readFileSync(join(import.meta.dirname, "..", "sandbox", "agent-dir.sh"), "utf8");
	assert.match(script, /user_skills=\/opt\/pstack\/user-skills/);
	assert.match(script, /\[ -d "\$user_skills\/pi-agent" \]/);
	assert.match(script, /ln -s "\$user_skills\/pi-agent" "\$dst\/skills"/);
	assert.match(script, /\[ -d "\$user_skills\/agents" \]/);
	assert.match(script, /ln -s "\$user_skills\/agents" \/home\/agent\/\.agents\/skills/);
});

test("agent-dir.sh writes the Exa-only file into the agent folder after copying the image's", () => {
	const script = readFileSync(join(import.meta.dirname, "..", "sandbox", "agent-dir.sh"), "utf8");
	assert.ok(script.includes(`printf '%s\\n' '{"webSearch": {"allowedProviders": ["exa"]}}' > "$dst/web-search.json"`));
	assert.ok(script.indexOf(`printf '%s\\n' '{"webSearch"`) > script.indexOf("done\n"), "after the copy loop");
});

test("agent-dir.sh replaces a read-only web-search.json left by the image or an earlier start", { skip: spawnSync("sh", ["-c", "exit 0"]).status !== 0 }, () => {
	const script = readFileSync(join(import.meta.dirname, "..", "sandbox", "agent-dir.sh"), "utf8");
	const part = /# web-search: begin\r?\n([\s\S]*?)# web-search: end/.exec(script)?.[1] ?? "";
	assert.ok(part, "the marked part exists");
	const dir = mkdtempSync(join(tmpdir(), "pstack-agentdir-"));
	try {
		const file = join(dir, "web-search.json");
		writeFileSync(file, '{"other":1}');
		chmodSync(file, 0o444);
		writeFileSync(join(dir, "part.sh"), `set -eu\n${part}`);
		const r = spawnSync("sh", [join(dir, "part.sh")], { env: { ...process.env, dst: dir }, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
		assert.equal(readFileSync(file, "utf8"), '{"webSearch": {"allowedProviders": ["exa"]}}\n');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A temp folder for the briefs and a host home with Pi's settings.json.
function scratch(settings?: object): { dir: string; home: string; briefs: string; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "pstack-launch-"));
	const home = join(dir, "home");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	if (settings) writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify(settings));
	return { dir, home, briefs: join(dir, "briefs"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const piArgs = (model?: string) => (paths: Record<string, string>) => [
	"--mode", "json", "-p", ...(model ? ["--model", model] : []), ...(paths["agent.md"] ? ["--append-system-prompt", paths["agent.md"]] : []), `@${paths["task.md"]}`,
];

test("launchPi writes the brief to the read-only briefs mount and runs pi through run-agent.sh by exec", async () => {
	const s = scratch();
	try {
		const c = config({ briefs: s.briefs, keys: { ANTHROPIC_API_KEY: "sk-ant-secret-value", OPENAI_API_KEY: "sk-openai-secret" } });
		const calls: Call[] = [];
		const sandbox = new ContainerSandbox(c, fakeRun((call) => (call.args[1] === "inspect" ? { code: 0, stdout: "true\n" } : { code: 0, stdout: "" }), calls), Date.now, s.home);
		let given: Record<string, string> = {};
		const launch = await sandbox.launchPi("a7", { "task.md": "the task", "agent.md": "the role" }, "/work/trees/story-1", { PSTACK_DEPTH: "2", PATH: "/host/bin", GH_TOKEN: "ghp_x" }, (paths) => {
			given = paths;
			return piArgs("anthropic/claude-haiku-4-5")(paths);
		});
		assert.deepEqual(calls.map((c) => c.args), [inspect], "the container is checked first, and nothing else runs");
		assert.deepEqual(given, { "task.md": "/briefs/a7/task.md", "agent.md": "/briefs/a7/agent.md" });
		const runDir = join(s.briefs, "a7");
		assert.equal(readFileSync(join(runDir, "task.md"), "utf8"), "the task");
		assert.equal(readFileSync(join(runDir, "agent.md"), "utf8"), "the role");

		assert.equal(launch.command, "/usr/bin/docker");
		assert.deepEqual(launch.args, [
			"exec", "-i", "-w", "/work/trees/story-1", "-e", "PSTACK_DEPTH", "-e", "PSTACK_IN_SANDBOX", "-e", "ANTHROPIC_API_KEY", c.name,
			"/opt/pstack/sandbox/run-agent.sh", "a7", "pi", "--mode", "json", "-p", "--model", "anthropic/claude-haiku-4-5",
			"--append-system-prompt", "/briefs/a7/agent.md", "@/briefs/a7/task.md",
		]);
		assert.equal(launch.cwd, c.mainRoot);
		// The engine client copies each -e name's value from its own environment: the key is there, never in the arguments.
		// Only the run's own provider's key goes in: OPENAI_API_KEY is not among the -e names above.
		assert.equal(launch.env.ANTHROPIC_API_KEY, "sk-ant-secret-value");
		assert.ok(!launch.args.some((a) => a.includes("sk-ant-secret-value")));
		assert.equal(launch.env.PSTACK_DEPTH, "2");
		assert.equal(launch.env.PSTACK_IN_SANDBOX, "1");
		// The client itself runs on the host, without GitHub credentials.
		assert.equal(launch.env.GH_TOKEN, undefined);
		assert.equal(launch.env.GH_CONFIG_DIR, join(s.home, ".pi", "agent", "pstack", "no-gh-config"));
		assert.equal(launch.env.GIT_SSH_COMMAND, "false");

		launch.cleanup();
		assert.ok(!existsSync(runDir));
	} finally {
		s.done();
	}
});

test("launchPi maps a host cwd into the sandbox and fails for one outside it", async () => {
	const s = scratch();
	try {
		const c = config({ briefs: s.briefs });
		const sandbox = new ContainerSandbox(c, running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		const dirOf = async (cwd: string) => {
			const launch = await sandbox.launchPi("a1", { "task.md": "t" }, cwd, {}, piArgs("anthropic/x"));
			return launch.args[launch.args.indexOf("-w") + 1];
		};
		assert.equal(await dirOf("/work"), "/work");
		assert.equal(await dirOf("/src/pkg"), "/src/pkg");
		assert.equal(await dirOf(join(c.mainRoot, "pkg")), "/src/pkg");
		const outside = join(home, "elsewhere");
		await assert.rejects(dirOf(outside), { message: `${outside} is outside the sandbox` });

		// A POSIX checkout that itself sits under /src maps as a host path first.
		const nested = new ContainerSandbox(config({ briefs: s.briefs, mainRoot: "/src/app" }), running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		const nestedDir = async (cwd: string) => {
			const launch = await nested.launchPi("a2", { "task.md": "t" }, cwd, {}, piArgs("anthropic/x"));
			return launch.args[launch.args.indexOf("-w") + 1];
		};
		assert.equal(await nestedDir("/src/app/x"), "/src/x");
		assert.equal(await nestedDir("/work/trees/a"), "/work/trees/a");
	} finally {
		s.done();
	}
});

test("launchPi runs the host's default model when the run names none", async () => {
	const s = scratch({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" });
	try {
		const sandbox = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		const unnamed = await sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs());
		assert.deepEqual(unnamed.args.slice(unnamed.args.indexOf("pi")), ["pi", "--model", "anthropic/claude-sonnet-4-5", "--mode", "json", "-p", "@/briefs/a1/task.md"]);
		// A bare model id is the run's own choice: it stays, and the key is the default provider's.
		const bare = await sandbox.launchPi("a2", { "task.md": "t" }, "/work", {}, piArgs("claude-haiku-4-5"));
		assert.deepEqual(bare.args.slice(bare.args.indexOf("pi")), ["pi", "--mode", "json", "-p", "--model", "claude-haiku-4-5", "@/briefs/a2/task.md"]);
		assert.ok(bare.args.includes("ANTHROPIC_API_KEY"));
	} finally {
		s.done();
	}
});

test("a leftover or linked run folder in the briefs folder is replaced, never followed", async () => {
	const s = scratch();
	try {
		const target = join(s.dir, "host-folder");
		mkdirSync(target);
		writeFileSync(join(target, "task.md"), "a host file");
		mkdirSync(s.briefs);
		symlinkSync(target, join(s.briefs, "a1"), "junction");
		const sandbox = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		const launch = await sandbox.launchPi("a1", { "task.md": "the task" }, "/work", {}, piArgs("anthropic/x"));
		assert.equal(readFileSync(join(target, "task.md"), "utf8"), "a host file");
		assert.ok(!lstatSync(join(s.briefs, "a1")).isSymbolicLink());
		assert.equal(readFileSync(join(s.briefs, "a1", "task.md"), "utf8"), "the task");
		launch.cleanup();
		assert.equal(readFileSync(join(target, "task.md"), "utf8"), "a host file");
	} finally {
		s.done();
	}
});

test("launchPi refuses a provider without an api_key, naming it", async () => {
	const s = scratch({ defaultProvider: "openai" });
	try {
		const c = config({ briefs: s.briefs, keys: {} });
		const calls: Call[] = [];
		const sandbox = new ContainerSandbox(c, running(() => ({ code: 0, stdout: "" }), calls), Date.now, s.home);
		const refused = (provider: string) => ({ message: `${provider} has no API key, and isolated agents need one: add an api_key for it in auth.json, or stop the container engine to run agents on the host` });
		// An OAuth login only: auth.json gave no key.
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("anthropic/claude-haiku-4-5")), refused("anthropic"));
		// No model: Pi's defaultProvider.
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs()), refused("openai"));
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("claude-haiku-4-5")), refused("openai"));
		// A provider pstack has no key name for.
		const keyed = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), calls), Date.now, s.home);
		await assert.rejects(keyed.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("google/gemini-2.5-pro")), refused("google"));
		// Asked before a run starts, as the task tool and the rubber duck do.
		assert.equal(sandbox.keyProblem("anthropic/claude-haiku-4-5"), refused("anthropic").message);
		assert.equal(sandbox.keyProblem(undefined), refused("openai").message);
		assert.equal(keyed.keyProblem("anthropic/claude-haiku-4-5"), undefined);
		assert.equal(calls.length, 0, "nothing runs in the container");
		assert.ok(!existsSync(join(s.briefs, "a1")), "nothing is written to the briefs folder");
	} finally {
		s.done();
	}
});

test("launchPi refuses a run with no model when Pi has no defaultProvider", async () => {
	const s = scratch({});
	try {
		const sandbox = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs()), {
			message: "the run names no model and ~/.pi/agent/settings.json has no defaultProvider, so pstack can't tell which API key to pass into the container",
		});
	} finally {
		s.done();
	}
});

test("launchPi refuses a run id that could leave the briefs folder", async () => {
	const s = scratch();
	try {
		const sandbox = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), []), Date.now, s.home);
		await assert.rejects(sandbox.launchPi("../a1", { "task.md": "t" }, "/work", {}, piArgs("anthropic/x")), { message: "../a1 is not a valid run id" });
	} finally {
		s.done();
	}
});

// The pid of a process that has exited.
const gonePid = (): number => spawnSync(process.execPath, ["-e", ""]).pid as number;

test("stopRun on a vanished container or client does not throw", async () => {
	const calls: Call[] = [];
	const vanished = new ContainerSandbox(config(), fakeRun(() => ({ code: 1, stdout: "", stderr: "Error: No such container: pstack-0123456789ab-42\n" }), calls));
	await vanished.stopRun("a7", gonePid(), () => true);
	await vanished.stopRun("a7", undefined, () => true);
	assert.deepEqual(calls[0].args, ["exec", "pstack-0123456789ab-42", "/opt/pstack/sandbox/stop-agent.sh", "a7"]);
	assert.equal(calls[0].timeoutMs, 20_000);

	// An engine call that throws still lets the client kill run.
	const throwing = new ContainerSandbox(config(), async () => {
		throw new Error("spawn docker ENOENT");
	});
	await throwing.stopRun("a7", gonePid(), () => true);
});

// A sandbox for SubagentManager tests: only launchPi and stopRun are used.
function fakeSandbox(launchPi: () => Promise<PiLaunch>, stops: { runId: string; pid?: number; exited?: () => boolean }[] = []): Sandbox {
	return {
		mode: "container",
		launchPi,
		stopRun: async (runId: string, pid?: number, exited?: () => boolean) => {
			stops.push({ runId, pid, exited });
		},
	} as unknown as Sandbox;
}

const spawnOptions = (sandbox: Sandbox): SpawnOptions => ({ label: "l", agent: "general", prompt: "the task", cwd: ".", readonly: true, background: true, depth: 0, sandbox });

test("a launchPi that throws ends the run as failed with its message", async () => {
	const manager = new SubagentManager(() => {});
	const message = "anthropic has no API key, and isolated agents need one: add an api_key for it in auth.json, or stop the container engine to run agents on the host";
	const run = manager.start("a1", spawnOptions(fakeSandbox(async () => Promise.reject(new Error(message)))));
	assert.equal(run.status, "running");
	const done = await run.done;
	assert.equal(done.status, "failed");
	assert.equal(done.error, message);
	assert.ok(done.endedAt !== undefined);
	assert.equal(manager.stop("a1"), false, "nothing is left to stop");
});

test("a run stopped while its container starts is marked stopped and never spawned", async () => {
	const manager = new SubagentManager(() => {});
	let release!: (launch: PiLaunch) => void;
	const stops: { runId: string }[] = [];
	const run = manager.start("a1", spawnOptions(fakeSandbox(() => new Promise((resolve) => (release = resolve)), stops)));
	assert.equal(manager.stop("a1"), true);
	let spawned = false;
	let cleaned = 0;
	release({
		get command() {
			spawned = true;
			return process.execPath;
		},
		args: [],
		cwd: ".",
		env: {},
		cleanup: () => cleaned++,
	});
	const done = await run.done;
	assert.equal(done.status, "stopped");
	assert.equal(spawned, false);
	assert.equal(cleaned, 1);
	assert.deepEqual(stops, [], "there is no process to stop");
});

test("stop tells the sandbox whether the client has exited, so no late SIGKILL reaches a reused pid", async () => {
	const manager = new SubagentManager(() => {});
	const stops: { runId: string; pid?: number; exited?: () => boolean }[] = [];
	const launch: PiLaunch = { command: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"], cwd: ".", env: { ...process.env }, cleanup: () => {} };
	const run = manager.start("a1", spawnOptions(fakeSandbox(async () => launch, stops)));
	// The launch resolves and the client spawns on a later tick.
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(manager.stop("a1"), true);
	assert.equal(stops.length, 1);
	const [stop] = stops;
	assert.equal(stop.runId, "a1");
	assert.equal(typeof stop.pid, "number");
	assert.equal(stop.exited?.(), false);
	process.kill(stop.pid as number);
	const done = await run.done;
	assert.equal(done.status, "stopped");
	assert.equal(stop.exited?.(), true);
});

// ---- code in and out: the volume clone, worktrees, bundles and the epic folder ----

const NAME = "pstack-0123456789ab-42";
// The command exec'd in the container, after the engine's own arguments.
// A command wrapped in umask 000 (the ones that write under /outbox) is shown as the command itself.
const unwrapped = (command: string[]): string[] => (command[0] === "sh" && command[1] === "-c" && command[2] === OUTBOX_UMASK ? command.slice(4) : command);
const inContainer = (call: Call): string[] => unwrapped(call.args.slice(call.args.indexOf(NAME) + 1));
const rawInContainer = (call: Call): string[] => call.args.slice(call.args.indexOf(NAME) + 1);
const gitIn = (...args: string[]) => ["git", "-c", "safe.directory=*", ...args];

test("sandboxStartPoint maps origin refs, host branches and shas", () => {
	assert.equal(sandboxStartPoint("origin/main"), "refs/src/origin/main");
	assert.equal(sandboxStartPoint("origin/release/2.0"), "refs/src/origin/release/2.0");
	assert.equal(sandboxStartPoint("dev"), "refs/src/heads/dev");
	assert.equal(sandboxStartPoint("pstack/s1-add-a-flag-a3"), "refs/src/heads/pstack/s1-add-a-flag-a3");
	const sha = "0123456789abcdef0123456789abcdef01234567";
	assert.equal(sandboxStartPoint(sha), sha);
	// No start is the main checkout's HEAD, as for a host worktree.
	for (const head of [undefined, "", "HEAD"]) assert.equal(sandboxStartPoint(head), "refs/src/HEAD");
	for (const bad of ["-x", "--upload-pack=evil", "a..b", "a b"]) assert.throws(() => sandboxStartPoint(bad), { message: `${bad} is not a valid branch name` });
});

test("createWorktree fetches from /src and adds the tree from the mapped start point", async () => {
	const calls: Call[] = [];
	// No clone in the volume yet.
	const sandbox = new ContainerSandbox(config(), running((call) => (inContainer(call).includes("--git-dir") ? { code: 128, stdout: "", stderr: "not a git repository" } : { code: 0, stdout: "" }), calls));
	const tree = await sandbox.createWorktree(config().mainRoot, "s1 Add a flag", "a3", "origin/main");
	assert.deepEqual(tree, { branch: "pstack/s1-add-a-flag-a3", dir: "/work/trees/s1-add-a-flag-a3" });
	const fetch = gitIn("-C", "/work/repo.git", "fetch", "/src", "+refs/heads/*:refs/src/heads/*", "+refs/remotes/origin/*:refs/src/origin/*", "+HEAD:refs/src/HEAD");
	assert.deepEqual(calls.map(inContainer), [
		gitIn("-C", "/work/repo.git", "rev-parse", "--git-dir"),
		gitIn("clone", "--bare", "/src", "/work/repo.git"),
		fetch,
		gitIn("-C", "/work/repo.git", "worktree", "add", "-b", "pstack/s1-add-a-flag-a3", "/work/trees/s1-add-a-flag-a3", "refs/src/origin/main"),
	]);

	// Cloned once: the next tree only fetches, here from a host branch.
	calls.length = 0;
	await sandbox.createWorktree(config().mainRoot, "s2 Stacked", "a4", "pstack/s1-add-a-flag-a3");
	assert.deepEqual(calls.map(inContainer), [fetch, gitIn("-C", "/work/repo.git", "worktree", "add", "-b", "pstack/s2-stacked-a4", "/work/trees/s2-stacked-a4", "refs/src/heads/pstack/s1-add-a-flag-a3")]);

	// No base: the main checkout's HEAD.
	calls.length = 0;
	await sandbox.createWorktree(config().mainRoot, "helper", "a5");
	assert.deepEqual(inContainer(calls[1]), gitIn("-C", "/work/repo.git", "worktree", "add", "-b", "pstack/helper-a5", "/work/trees/helper-a5", "refs/src/HEAD"));
});

test("a clone the volume kept from an earlier session is reused, and concurrent first trees clone once", async () => {
	const calls: Call[] = [];
	const kept = new ContainerSandbox(config(), running((call) => (inContainer(call).includes("--git-dir") ? { code: 0, stdout: "/work/repo.git\n" } : { code: 0, stdout: "" }), calls));
	await kept.createWorktree(config().mainRoot, "s1 x", "a1", "main");
	assert.ok(!calls.some((c) => inContainer(c).includes("clone")), "no clone over the kept one");

	calls.length = 0;
	const fresh = new ContainerSandbox(config(), running((call) => (inContainer(call).includes("--git-dir") ? { code: 128, stdout: "" } : { code: 0, stdout: "" }), calls));
	await Promise.all([fresh.createWorktree(config().mainRoot, "s1 x", "a1", "main"), fresh.createWorktree(config().mainRoot, "s2 y", "a2", "main")]);
	assert.equal(calls.filter((c) => inContainer(c).includes("clone")).length, 1);
});

test("in a linked worktree session, a tree with no base starts at the session's branch, or its detached commit", async () => {
	const session = join(home, "code", "repo-feature");
	const sha = "b".repeat(40);
	let branch = "refs/heads/feature/login\n";
	const host: { args: string[]; cwd: string }[] = [];
	const hostExec = async (_file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		host.push({ args, cwd });
		if (args[0] === "symbolic-ref") return branch ? { stdout: branch, stderr: "" } : { stdout: "", stderr: "", error: Object.assign(new Error("exit 1"), { code: 1 }) };
		return { stdout: `${sha}\n`, stderr: "" };
	};
	const calls: Call[] = [];
	let serves = true;
	const reply = (call: Call) => (inContainer(call).some((a) => a.includes(sha)) && inContainer(call).includes("fetch") && !serves ? { code: 128, stdout: "", stderr: `fatal: remote error: upload-pack: not our ref ${sha}\n` } : { code: 0, stdout: "" });
	const sandbox = new ContainerSandbox(config({ session }), running(reply, calls), Date.now, home, hostExec);
	await sandbox.createWorktree(session, "helper", "a5");
	assert.deepEqual(inContainer(calls.at(-1) as Call), gitIn("-C", "/work/repo.git", "worktree", "add", "-b", "pstack/helper-a5", "/work/trees/helper-a5", "refs/src/heads/feature/login"));
	assert.ok(host.every((h) => h.cwd === session), "the session's HEAD is read in the session's checkout");

	// Detached: the commit is fetched from /src by its id.
	branch = "";
	calls.length = 0;
	await sandbox.createWorktree(session, "helper", "a6", "HEAD");
	assert.deepEqual(calls.slice(-2).map(inContainer), [
		gitIn("-C", "/work/repo.git", "fetch", "--no-tags", "/src", `+${sha}:refs/src/detached`),
		gitIn("-C", "/work/repo.git", "worktree", "add", "-b", "pstack/helper-a6", "/work/trees/helper-a6", sha),
	]);
	serves = false;
	await assert.rejects(sandbox.createWorktree(session, "helper", "a7"), { message: `the session's HEAD is detached at ${sha}, which /src can't serve: fatal: remote error: upload-pack: not our ref ${sha}` });
	// A base the run names is used as it is.
	calls.length = 0;
	await sandbox.createWorktree(session, "helper", "a8", "main");
	assert.deepEqual(inContainer(calls.at(-1) as Call).at(-1), "refs/src/heads/main");
});

test("createWorktree fails with git's output, and refuses a start it cannot map", async () => {
	const sandbox = new ContainerSandbox(config(), running((call) => (inContainer(call).includes("worktree") ? { code: 128, stdout: "", stderr: "fatal: a branch named 'pstack/s1-x-a1' already exists\n" } : { code: 0, stdout: "" }), []));
	await assert.rejects(sandbox.createWorktree(config().mainRoot, "s1 x", "a1", "main"), /already exists/);
	await assert.rejects(sandbox.createWorktree(config().mainRoot, "s1 x", "a/../b", "main"), /is not a valid branch name/);
});

test("removeWorktree removes the tree and its branch in the clone, and reports a failure instead of throwing (but a lost engine throws)", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), running((call) => (inContainer(call).includes("branch") ? { code: 1, stdout: "", stderr: "error: branch not found\n" } : { code: 0, stdout: "" }), calls), Date.now, home, noHostBranch([]));
	const tree = { branch: "pstack/s1-x-a1", dir: "/work/trees/s1-x-a1" };
	assert.equal(await sandbox.removeWorktree(config().mainRoot, tree), "Could not delete local branch pstack/s1-x-a1: error: branch not found");
	assert.deepEqual(calls.map(inContainer), [
		gitIn("-C", "/work/repo.git", "worktree", "remove", "--force", "/work/trees/s1-x-a1"),
		gitIn("-C", "/work/repo.git", "branch", "-D", "pstack/s1-x-a1"),
	]);
	calls.length = 0;
	assert.equal(await sandbox.removeWorktree(config().mainRoot, { branch: "pstack/x", dir: "/work/trees/../../etc" }), "Could not remove worktree /work/trees/../../etc: /work/trees/../../etc is not a worktree under /work/trees");
	assert.equal(await sandbox.removeWorktree(config().mainRoot, { branch: "-D", dir: "/work/trees/a" }), "Could not remove worktree /work/trees/a: -D is not a valid branch name");
	assert.equal(await sandbox.removeWorktree(config().mainRoot, { branch: "main", dir: "/work/trees/a" }), "Could not remove worktree /work/trees/a: main is not a pstack/ branch");
	assert.equal(calls.length, 0);
	const down = new ContainerSandbox(config(), fakeRun(() => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" }), []));
	await assert.rejects(down.removeWorktree(config().mainRoot, tree), (error: Error) => error instanceof SandboxPaused && /Cannot connect/.test(error.message));
});

// A failed host git call, as runTool reports one: the error carries git's exit code.
const exited = (code: number, stderr = ""): ToolOutput => ({ stdout: "", stderr, error: Object.assign(new Error(`exit ${code}`), { code }) });

// The host's git, with no exported branch: rev-parse --verify --quiet exits 1 and prints nothing. Records each call.
function noHostBranch(host: string[]) {
	return async (_file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		host.push(`${args.join(" ")} in ${cwd}`);
		return args[0] === "rev-parse" ? exited(1) : { stdout: "", stderr: "" };
	};
}

test("removeWorktree deletes the exported branch in the host repo only when it is there, and reports a failure", async () => {
	const tree = { branch: "pstack/s1-x-a1", dir: "/work/trees/s1-x-a1" };
	const root = config().mainRoot;
	const verify = `rev-parse --verify --quiet refs/heads/pstack/s1-x-a1 in ${root}`;
	const missing: string[] = [];
	const without = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), []), Date.now, home, noHostBranch(missing));
	assert.equal(await without.removeWorktree(root, tree), undefined);
	assert.deepEqual(missing, [verify]);

	const present: string[] = [];
	let fail = false;
	const hostGit = async (_file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		present.push(`${args.join(" ")} in ${cwd}`);
		if (args[0] === "branch" && fail) return exited(1, "error: cannot delete branch checked out\n");
		return { stdout: args[0] === "rev-parse" ? "abc\n" : "", stderr: "" };
	};
	const withBranch = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), []), Date.now, home, hostGit);
	assert.equal(await withBranch.removeWorktree(root, tree), undefined);
	assert.deepEqual(present, [verify, `branch -D pstack/s1-x-a1 in ${root}`]);
	fail = true;
	assert.equal(await withBranch.removeWorktree(root, tree), "Could not delete branch pstack/s1-x-a1 in the host repo: error: cannot delete branch checked out");

	// A check that was refused or failed otherwise is reported, not taken as "no such branch".
	for (const answer of [{ stdout: "", stderr: "", error: new Error("your git, ssh or gh config changed since pstack loaded") }, exited(128, "fatal: not a git repository\n")]) {
		const calls: string[] = [];
		const refused = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), []), Date.now, home, async (_file, args) => (calls.push(args[0]), answer));
		assert.match((await refused.removeWorktree(root, tree)) ?? "", /^Could not check for branch pstack\/s1-x-a1 in the host repo: (your git|fatal: not a git repository)/);
		assert.deepEqual(calls, ["rev-parse"], "nothing is deleted after a failed check");
	}
});

// The outbox file a bundle create in the container writes: /outbox/<name> on the host side.
const bundleIn = (outbox: string, call: Call): string | undefined => {
	const target = inContainer(call).find((a) => a.startsWith("/outbox/"));
	return target && join(outbox, target.slice("/outbox/".length));
};

// A host repo for the bundle tests: an outbox folder and a fake host git that records each fetch and the bundle's bytes.
function outboxScratch() {
	const dir = mkdtempSync(join(tmpdir(), "pstack-outbox-"));
	const outbox = join(dir, "outbox");
	mkdirSync(outbox);
	const fetches: { args: string[]; cwd: string; bytes: string; copyAt: string }[] = [];
	const hostExec = async (_file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		const copyAt = args.at(-2) as string;
		fetches.push({ args, cwd, bytes: readFileSync(copyAt, "utf8"), copyAt });
		return { stdout: "", stderr: "" };
	};
	return { dir, outbox, fetches, hostExec, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("exportBranch bundles in the container and fetches into the host repo from mainRoot, never by force", async () => {
	const o = outboxScratch();
	try {
		const c = config({ outbox: o.outbox });
		const calls: Call[] = [];
		// The container writes the bundle into the outbox.
		const run = running((call) => {
			const bundle = bundleIn(o.outbox, call);
			if (bundle) writeFileSync(bundle, "BUNDLE BYTES");
			return { code: 0, stdout: "" };
		}, calls);
		const sandbox = new ContainerSandbox(c, run, Date.now, home, o.hostExec);
		await sandbox.exportBranch(c.mainRoot, { branch: "pstack/s1-x-a1", dir: "/work/trees/s1-x-a1" }, "0123456789abcdef0123456789abcdef01234567");
		assert.deepEqual(calls.map((call) => call.args.slice(0, 3)), [["exec", "-w", "/work/trees/s1-x-a1"]]);
		const command = inContainer(calls[0]);
		assert.match(command[7], /^\/outbox\/pstack__s1-x-a1-[0-9a-f]{16}\.bundle$/, "a name of its own for each export");
		assert.deepEqual(command, gitIn("-C", "/work/trees/s1-x-a1", "bundle", "create", command[7], "refs/heads/pstack/s1-x-a1", "^0123456789abcdef0123456789abcdef01234567"));
		// The container's uid need not be the host user's: what it writes in the outbox is readable and removable by the host.
		assert.deepEqual(rawInContainer(calls[0]), openUmask(command));
		assert.equal(o.fetches.length, 1);
		const [fetch] = o.fetches;
		assert.equal(fetch.cwd, c.mainRoot);
		assert.deepEqual(fetch.args, ["-c", "fetch.fsckObjects=true", "fetch", "--no-tags", "--no-recurse-submodules", fetch.copyAt, "refs/heads/pstack/s1-x-a1:refs/heads/pstack/s1-x-a1"]);
		// The host fetched its own copy, not the outbox file, and both are gone afterwards.
		assert.equal(fetch.bytes, "BUNDLE BYTES");
		assert.ok(!fetch.copyAt.startsWith(o.outbox));
		assert.ok(!existsSync(fetch.copyAt));
		assert.deepEqual(readdirSync(o.outbox), []);

		// Without a start, the whole branch is bundled.
		calls.length = 0;
		await sandbox.exportBranch(c.mainRoot, { branch: "pstack/s1-x-a1", dir: "/work/trees/s1-x-a1" });
		assert.notEqual(inContainer(calls[0])[7], command[7]);
		assert.deepEqual(inContainer(calls[0]).slice(-1), ["refs/heads/pstack/s1-x-a1"]);
	} finally {
		o.done();
	}
});

test("a link or hard link planted at the bundle path is refused, never followed, and left alone", async () => {
	const o = outboxScratch();
	try {
		const c = config({ outbox: o.outbox });
		const target = join(o.dir, "host-folder");
		mkdirSync(target);
		writeFileSync(join(target, "secret.txt"), "host data");
		let bundle = "";
		for (const [plant, link] of [[() => symlinkSync(target, bundle, "junction"), true], [() => linkSync(join(target, "secret.txt"), bundle), false]] as const) {
			// The container plants the entry instead of writing a bundle.
			const planting = (call: Call): Reply => {
				const at = bundleIn(o.outbox, call);
				if (at) {
					bundle = at;
					plant();
				}
				return { code: 0, stdout: "" };
			};
			const sandbox = new ContainerSandbox(c, running(planting, []), Date.now, home, o.hostExec);
			await assert.rejects(sandbox.exportBranch(c.mainRoot, { branch: "pstack/s1-x-a1", dir: "/work/trees/s1-x-a1" }), { message: "the exported bundle for pstack/s1-x-a1 is not a plain file" });
			assert.equal(o.fetches.length, 0, "nothing is fetched");
			assert.equal(readFileSync(join(target, "secret.txt"), "utf8"), "host data");
			assert.deepEqual(readdirSync(target), ["secret.txt"]);
			// A link is left where it is; a hard link's outbox name may go, which leaves the other name as it was.
			if (link) assert.ok(lstatSync(bundle).isSymbolicLink(), "the planted link is not removed through");
			rmSync(bundle, { force: true });
		}
	} finally {
		o.done();
	}
});

test("an export moves the host's branch forward, and a host branch that moved on its own is kept, with the tree's tip set beside it", async () => {
	const h = inPlace();
	try {
		const tree = join(h.work, "trees", "s1");
		h.must(h.dir, "clone", "-q", h.repo, tree);
		h.must(tree, "checkout", "-q", "-b", "pstack/s1");
		writeFileSync(join(tree, "s.txt"), "story\n");
		h.must(tree, "add", "-A");
		h.must(tree, "commit", "-q", "-m", "story");
		const tip = h.must(tree, "rev-parse", "HEAD").trim();
		const init = h.must(h.repo, "rev-parse", "HEAD").trim();

		// The host's branch is behind: it moves forward.
		h.must(h.repo, "branch", "pstack/s1", init);
		await h.sandbox.exportBranch(h.repo, { branch: "pstack/s1", dir: "/work/trees/s1" });
		assert.equal(h.must(h.repo, "rev-parse", "pstack/s1").trim(), tip);

		// Someone committed on the host's branch, and the tree moved on too: the host's commit is never dropped.
		h.must(h.repo, "checkout", "-q", "pstack/s1");
		writeFileSync(join(h.repo, "h.txt"), "host\n");
		h.must(h.repo, "add", "-A");
		h.must(h.repo, "commit", "-q", "-m", "host");
		h.must(h.repo, "checkout", "-q", "main");
		const hostTip = h.must(h.repo, "rev-parse", "pstack/s1").trim();
		writeFileSync(join(tree, "s.txt"), "story 2\n");
		h.must(tree, "commit", "-q", "-am", "story 2");
		const newTip = h.must(tree, "rev-parse", "HEAD").trim();
		await assert.rejects(h.sandbox.exportBranch(h.repo, { branch: "pstack/s1", dir: "/work/trees/s1" }), {
			message: `the host's pstack/s1 (${hostTip}) has commits the tree's does not, so it was kept; the tree's pstack/s1 (${newTip}) is at refs/pstack/diverged/pstack/s1`,
		});
		assert.equal(h.must(h.repo, "rev-parse", "pstack/s1").trim(), hostTip);
		assert.equal(h.must(h.repo, "rev-parse", "refs/pstack/diverged/pstack/s1").trim(), newTip);
	} finally {
		h.done();
	}
});

test("exportBranch refuses a branch or start that could read as an option or leave the tree", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), calls));
	await assert.rejects(sandbox.exportBranch(config().mainRoot, { branch: "--all", dir: "/work/trees/a" }), { message: "--all is not a valid branch name" });
	await assert.rejects(sandbox.exportBranch(config().mainRoot, { branch: "pstack/a", dir: "/work/trees/a" }, "-x"), { message: "-x is not a valid branch name" });
	await assert.rejects(sandbox.exportBranch(config().mainRoot, { branch: "pstack/a", dir: "/src" }), { message: "/src is not a worktree under /work/trees" });
	// The host force-fetches the branch: only pstack's own story branches.
	await assert.rejects(sandbox.exportBranch(config().mainRoot, { branch: "main", dir: "/work/trees/a" }), { message: "main is not a pstack/ branch" });
	assert.equal(calls.length, 0);
});

test("seedEpic makes the epic's folders in the volume and copies the host's newer files over them, links as links", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), calls));
	await sandbox.seedEpic(config().mainRoot, "2026-12-14-shop");
	assert.deepEqual(calls.map(inContainer), [
		["mkdir", "-p", "/work/epics/2026-12-14-shop/plans", "/work/epics/2026-12-14-shop/proof"],
		["cp", "-RPu", "/src/.pi/pstack/epics/2026-12-14-shop/.", "/work/epics/2026-12-14-shop/"],
	]);
	await assert.rejects(sandbox.seedEpic(config().mainRoot, "../x"), { message: "../x is not a valid epic slug" });
	const failing = new ContainerSandbox(config(), running((call) => (inContainer(call)[0] === "cp" ? { code: 1, stdout: "", stderr: "cp: cannot overwrite directory\n" } : { code: 0, stdout: "" }), []));
	await assert.rejects(failing.seedEpic(config().mainRoot, "2026-12-14-shop"), /cannot overwrite directory/);
});

test("syncEpic writes regular files only and refuses an escaping path", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-sync-"));
	try {
		const c = config({ mainRoot: join(dir, "repo") });
		const slug = "2026-12-14-shop";
		const epic = epicDir(c.mainRoot, slug);
		mkdirSync(epic, { recursive: true });
		writeFileSync(join(epic, "state.json"), "{}");
		// A link on the host's side: the container cannot make one, but the host checks anyway.
		const outside = join(dir, "outside");
		mkdirSync(outside);
		mkdirSync(join(epic, "proof"));
		symlinkSync(outside, join(epic, "proof", "s9"), "junction");
		const b64 = (text: string) => Buffer.from(text).toString("base64");
		const listing = {
			files: [
				{ path: "spec.md", base64: b64("# Spec") },
				{ path: "plans/s1.md", base64: b64("the plan") },
				{ path: "proof/s1/run.log", base64: b64("ok") },
				{ path: "../x", base64: b64("escaped") },
				{ path: "plans/../../x", base64: b64("escaped") },
				{ path: "/etc/passwd", base64: b64("absolute") },
				{ path: "C:\\Windows\\x", base64: b64("absolute") },
				{ path: "state.json", base64: b64('{"approved":true}') },
				{ path: "proof/s9/run.log", base64: b64("through the link") },
				// The user reviews held curator edits from the host's curator/: an agent never writes there.
				{ path: "curator/code-writer.md", base64: b64("model: opus") },
				{ path: "plans", base64: b64("a file where the folder goes") },
				{ path: "proof", base64: b64("a file where the folder goes") },
				{ path: "spec.md/x", base64: b64("under the spec") },
				{ path: "plans/s2.md" },
			],
			skipped: [
				{ path: "proof/s1/shot.png", why: "symlink" },
				{ path: "spec.md", why: "missing" },
			],
		};
		const calls: Call[] = [];
		const sandbox = new ContainerSandbox(c, running(() => ({ code: 0, stdout: JSON.stringify(listing) }), calls));
		const lines = await sandbox.syncEpic(c.mainRoot, slug);

		assert.deepEqual(calls.map((call) => call.args.slice(0, 3)), [["exec", "-w", "/work"]]);
		assert.deepEqual(inContainer(calls[0]), ["node", "/opt/pstack/sandbox/export-files.mjs", "--max-total", String(9 * 1024 * 1024), `/work/epics/${slug}`, "spec.md", "plans", "proof"]);
		assert.equal(readFileSync(join(epic, "spec.md"), "utf8"), "# Spec");
		assert.equal(readFileSync(join(epic, "plans", "s1.md"), "utf8"), "the plan");
		assert.equal(readFileSync(join(epic, "proof", "s1", "run.log"), "utf8"), "ok");
		assert.ok(!existsSync(join(epicDir(c.mainRoot, "x"))) && !existsSync(join(c.mainRoot, ".pi", "pstack", "x")), "../x is not written");
		assert.equal(readFileSync(join(epic, "state.json"), "utf8"), "{}", "the host's own state is never written");
		assert.deepEqual(readdirSync(outside), [], "nothing is written through a link");
		assert.ok(!existsSync(join(epic, "plans", "s2.md")));
		assert.ok(!existsSync(join(epic, "curator")), "nothing is written to curator/");
		assert.deepEqual(lines, [
			"Not copied from the epic folder: proof/s1/shot.png (symlink).",
			"Not copied from the epic folder: ../x (path with ..).",
			"Not copied from the epic folder: plans/../../x (path with ..).",
			"Not copied from the epic folder: /etc/passwd (absolute path).",
			"Not copied from the epic folder: C:\\Windows\\x (absolute path).",
			"Not copied from the epic folder: state.json (not spec.md or a file in plans or proof).",
			`Not copied from the epic folder: proof/s9/run.log (.pi/pstack/epics/${slug}/proof/s9 is a link on the host).`,
			"Not copied from the epic folder: curator/code-writer.md (not spec.md or a file in plans or proof).",
			"Not copied from the epic folder: plans (not spec.md or a file in plans or proof).",
			"Not copied from the epic folder: proof (not spec.md or a file in plans or proof).",
			"Not copied from the epic folder: spec.md/x (not spec.md or a file in plans or proof).",
			"Not copied from the epic folder: plans/s2.md (not a file entry).",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("syncEpic never writes a git, hook, agent or Pi settings path into the epic folder", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-sync-denied-"));
	try {
		const c = config({ mainRoot: join(dir, "repo") });
		const slug = "2026-12-14-shop";
		const epic = epicDir(c.mainRoot, slug);
		mkdirSync(epic, { recursive: true });
		const denied = ["plans/.git/config", "proof/s1/.GIT/hooks/pre-commit", "proof/s1/AGENTS.md", "plans/CLAUDE.md", "proof/s1/.husky/pre-commit", "plans/.gitattributes", "proof/s1/.agents/skills/x/SKILL.md"];
		const listing = { files: [...denied, "plans/s1.md"].map((path) => ({ path, base64: Buffer.from("x").toString("base64") })), skipped: [] };
		const sandbox = new ContainerSandbox(c, running(() => ({ code: 0, stdout: JSON.stringify(listing) }), []));
		const lines = await sandbox.syncEpic(c.mainRoot, slug);
		assert.deepEqual(lines, denied.map((path) => `Not copied from the epic folder: ${path} (a git, hook, editor, agent or Pi settings path).`));
		assert.equal(readFileSync(join(epic, "plans", "s1.md"), "utf8"), "x");
		for (const path of denied) assert.ok(!existsSync(join(epic, ...path.split("/"))), path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("syncEpic writes at most 2,000 files and lists at most 20 it did not copy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-sync-many-"));
	try {
		const c = config({ mainRoot: join(dir, "repo") });
		const slug = "2026-12-14-shop";
		const names = Array.from({ length: 2025 }, (_, i) => `plans/n${String(i).padStart(4, "0")}.md`);
		const listing = { files: names.map((path) => ({ path, base64: "eA==" })), skipped: [{ path: "proof/s1/a", why: "symlink" }] };
		const lines = await new ContainerSandbox(c, running(() => ({ code: 0, stdout: JSON.stringify(listing) }), [])).syncEpic(c.mainRoot, slug);
		assert.equal(readdirSync(join(epicDir(c.mainRoot, slug), "plans")).length, 2000);
		assert.ok(!existsSync(join(epicDir(c.mainRoot, slug), "plans", "n2000.md")));
		assert.equal(lines.length, 21);
		assert.equal(lines[0], "Not copied from the epic folder: proof/s1/a (symlink).");
		assert.equal(lines[1], "Not copied from the epic folder: plans/n2000.md (over 2000 files).");
		assert.equal(lines[20], "And 6 more not copied from the epic folder.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("syncEpic fails with a reason when the export does not run or prints no listing", async () => {
	const broken = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: '{"files": [' }), []));
	await assert.rejects(broken.syncEpic(config().mainRoot, "2026-12-14-shop"), { message: "the epic folder's export printed no readable listing" });
	const failed = new ContainerSandbox(config(), running(() => ({ code: 2, stdout: "", stderr: "usage" }), []));
	await assert.rejects(failed.syncEpic(config().mainRoot, "2026-12-14-shop"), /failed in the container \(exit 2\): usage/);
	await assert.rejects(failed.syncEpic(config().mainRoot, "Shop"), { message: "Shop is not a valid epic slug" });
});

test("a sync with more than the engine's output can carry writes the files that fit and reports the rest", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-sync-big-"));
	try {
		const c = config({ mainRoot: join(dir, "repo") });
		const slug = "2026-12-14-shop";
		// The volume's epic folder: three 4 MiB proof files, 12 MiB in all, over the 9 MiB a sync may carry.
		const volume = join(dir, "volume");
		mkdirSync(join(volume, "proof", "s1"), { recursive: true });
		for (const name of ["a.png", "b.png", "c.png"]) writeFileSync(join(volume, "proof", "s1", name), Buffer.alloc(4 * 1024 * 1024, name));
		writeFileSync(join(volume, "spec.md"), "# Spec");
		// The real export-files.mjs, run with the engine's real output cap, on the volume folder standing in for /work/epics/<slug>.
		const run: ExecLike = async (file, args, timeoutMs) => {
			if (args[1] === "inspect") return { code: 0, stdout: "true\n" };
			const command = args.slice(args.indexOf(NAME) + 1);
			assert.equal(command[0], "node");
			const script = join(import.meta.dirname, "..", "sandbox", "export-files.mjs");
			return defaultExec(process.execPath, [script, ...command.slice(2).map((a) => (a === `/work/epics/${slug}` ? volume : a))], timeoutMs);
		};
		const lines = await new ContainerSandbox(c, run).syncEpic(c.mainRoot, slug);
		const epic = epicDir(c.mainRoot, slug);
		assert.equal(readFileSync(join(epic, "spec.md"), "utf8"), "# Spec");
		assert.equal(readFileSync(join(epic, "proof", "s1", "a.png")).length, 4 * 1024 * 1024);
		assert.equal(readFileSync(join(epic, "proof", "s1", "b.png")).length, 4 * 1024 * 1024);
		assert.ok(!existsSync(join(epic, "proof", "s1", "c.png")));
		assert.deepEqual(lines, ["Not copied from the epic folder: proof/s1/c.png (over 9 MiB in total)."]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- own-session runs in place: the checkout's state goes in, the run's tree comes back as a commit ----

const KEPT_DIR = (home: string) => join(home, ".pi", "agent", "pstack", "outbox", "0123456789ab");

/**
 * A host checkout, and a fake engine that runs the in-place commands for real: /work is a folder `work` whose runs/<id>
 * is a clone of the checkout, /briefs and /outbox are the host folders, and the host's git (deps.exec) is plain local git.
 * Nothing reaches a network. `result` replaces the commit the container's commit-tree made (it gets the tree, the start
 * and that commit); `bundle` replaces the container's `git bundle create` (it gets the tree and the host path of the file).
 */
function inPlace(o: { result?: (tree: string, start: string, made: string) => string; bundle?: (tree: string, output: string) => void; alive?: () => boolean; hooksPath?: string; linked?: boolean } = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pstack-inplace-")));
	const [repo, work, briefs, outbox, home] = ["repo", "work", "briefs", "outbox", "home"].map((name) => join(dir, name));
	for (const each of [repo, join(work, "runs"), outbox, home]) mkdirSync(each, { recursive: true });
	const gitConfig = join(dir, "gitconfig");
	// maintenance.auto off: a fetch would leave git maintenance running, still writing in .git/objects when done() removes it.
	writeFileSync(gitConfig, `[user]\n\tname = t\n\temail = t@x\n[core]\n\tautocrlf = false\n${o.hooksPath ? `\thooksPath = ${o.hooksPath}\n` : ""}[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n`);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
	const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, env, encoding: "utf8" });
	const must = (cwd: string, ...args: string[]): string => {
		const out = git(cwd, ...args);
		if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
		return out.stdout;
	};
	must(repo, "init", "-q");
	writeFileSync(join(repo, "a.txt"), "one\n");
	writeFileSync(join(repo, ".gitignore"), "*.log\n");
	must(repo, "add", "-A");
	must(repo, "commit", "-q", "-m", "init");
	// `linked`: the session is in a linked worktree of the repo, on branch feature with a commit of its own.
	let session: string | undefined;
	if (o.linked) {
		session = join(dir, "wt");
		must(repo, "worktree", "add", "-q", "-b", "feature", session);
		writeFileSync(join(session, "b.txt"), "feature\n");
		must(session, "add", "-A");
		must(session, "commit", "-q", "-m", "feature");
	}
	const host: { args: string[]; cwd: string }[] = [];
	const hostExec = async (_file: string, args: string[], cwd: string): Promise<ToolOutput> => {
		host.push({ args, cwd });
		const out = git(cwd, ...args);
		return { stdout: out.stdout, stderr: out.stderr, error: out.status === 0 ? undefined : Object.assign(new Error(`git exited ${out.status}`), { code: out.status }) };
	};
	const roots: [string, string][] = [["/work/", work], ["/briefs/", briefs], ["/outbox/", outbox]];
	const toHost = (arg: string): string => {
		for (const [prefix, at] of roots) {
			const i = arg.indexOf(prefix);
			if (i === 0 || (i > 0 && arg[i - 1] === "=")) return `${arg.slice(0, i)}${at}/${arg.slice(i + prefix.length)}`;
		}
		return arg;
	};
	// What the host sent through the briefs mount, read when the container used it.
	const sent: Record<string, string> = {};
	const commands: string[][] = [];
	// The commands that ran with umask 000.
	const umasked: string[][] = [];
	const ok = { code: 0, stdout: "" };
	const run: ExecLike = async (_file, args) => {
		if (!(o.alive?.() ?? true)) return { code: 1, stdout: "", stderr: "error during connect: the engine is gone\n" };
		if (args[1] === "inspect") return { code: 0, stdout: "true\n" };
		const raw = args.slice(args.indexOf(NAME) + 1);
		const command = unwrapped(raw);
		commands.push(command);
		if (raw !== command) umasked.push(command);
		for (const a of command) if (a.startsWith("/briefs/")) sent[a.slice(a.lastIndexOf("/") + 1)] = readFileSync(toHost(a), "utf8");
		const [cmd, ...rest] = command;
		if (cmd === "mkdir") {
			mkdirSync(toHost(rest.at(-1) as string), { recursive: true });
			return ok;
		}
		if (cmd === "node") {
			const out = spawnSync(process.execPath, [rest[0], rest[1], ...rest.slice(2).map(toHost)], { encoding: "utf8" });
			return { code: out.status, stdout: out.stdout, stderr: out.stderr };
		}
		if (cmd !== "git") return { code: 127, stdout: "", stderr: `${cmd}: not found\n` };
		const g = rest.slice(2);
		if (g[1] === "/work/repo.git") {
			if (g[2] === "worktree") {
				const tree = toHost(g[5]);
				must(dir, "clone", "-q", "--no-checkout", repo, tree);
				must(tree, "checkout", "-q", "--detach", g[6]);
				// The clone's refs/src/HEAD: /src's HEAD, which the host has.
				must(tree, "update-ref", "refs/src/HEAD", g[6]);
			}
			return ok;
		}
		if (g[2] === "bundle" && o.bundle) {
			o.bundle(toHost(g[1]), toHost(g[4]));
			return ok;
		}
		const out = git(dir, ...g.map(toHost));
		if (g.includes("commit-tree") && o.result && out.status === 0) return { code: 0, stdout: `${o.result(toHost(g[1]), g[g.indexOf("-p") + 1], out.stdout.trim())}\n` };
		return { code: out.status, stdout: out.stdout, stderr: out.stderr };
	};
	const c = config({ mainRoot: repo, briefs, outbox, session });
	const sandbox = new ContainerSandbox(c, run, Date.now, home, hostExec);
	/** A commit on `parent` in `tree` made with git's plumbing: each entry [mode, path, content], or [path] to delete. */
	const craft = (tree: string, parent: string, entries: ([string, string, string] | [string])[]): string => {
		must(tree, "read-tree", parent);
		for (const entry of entries) {
			if (entry.length === 1) {
				must(tree, "update-index", "--force-remove", entry[0]);
				continue;
			}
			const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: tree, env, input: entry[2], encoding: "utf8" }).stdout.trim();
			must(tree, "update-index", "--add", "--cacheinfo", `${entry[0]},${blob},${entry[1]}`);
		}
		return must(tree, "commit-tree", must(tree, "write-tree").trim(), "-p", parent, "-m", "crafted").trim();
	};
	// Another session's sandbox on the same container: it has no starts in memory.
	const fresh = () => new ContainerSandbox(c, run, Date.now, home, hostExec);
	return { dir, repo, session, work, briefs, outbox, home, sandbox, fresh, host, commands, umasked, sent, must, craft, tree: (id: string) => join(work, "runs", id), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("git's raw change list is read whole or not at all", () => {
	const sha = "0".repeat(40);
	assert.deepEqual(rawEntries(""), []);
	assert.deepEqual(rawEntries(`:100644 100644 ${sha} ${sha} M\0a b.txt\0:000000 120000 ${sha} ${sha} A\0l\0`), [
		{ path: "a b.txt", modes: ["100644", "100644"] },
		{ path: "l", modes: ["000000", "120000"] },
	]);
	// A trailing partial record, a record with no path, and text that is no record: nothing is read.
	assert.equal(rawEntries(`:100644 100644 ${sha} ${sha} M\0a.txt\0:100644 100644 ${sha} ${sha} M\0b.txt`), undefined);
	assert.equal(rawEntries(`:100644 100644 ${sha} ${sha} M\0`), undefined);
	assert.equal(rawEntries(`:100644 100644 ${sha} ${sha} M\0\0`), undefined);
	assert.equal(rawEntries("diff --git a/x b/x\0"), undefined);
	assert.equal(rawEntries(`a.txt\0:100644 100644 ${sha} ${sha} M\0b.txt\0`), undefined);
});

/** The host's git calls that write the checkout. */
const applies = (host: { args: string[] }[]) => host.filter((h) => h.args.includes("apply"));

test("an in-place run starts from HEAD plus uncommitted and untracked files", async () => {
	const s = inPlace();
	try {
		const head = s.must(s.repo, "rev-parse", "HEAD").trim();
		writeFileSync(join(s.repo, "a.txt"), "one\ntwo\n");
		mkdirSync(join(s.repo, "notes"));
		writeFileSync(join(s.repo, "notes", "new.md"), "new\n");
		writeFileSync(join(s.repo, "build.log"), "ignored\n");
		const status = s.must(s.repo, "status", "--porcelain");

		assert.equal(await s.sandbox.startInPlace(s.repo, join(s.repo, "notes"), "a1-0f0f"), "/work/runs/a1-0f0f/notes");
		// The host sent the tracked diff against HEAD and the untracked files git does not ignore, through the read-only briefs mount.
		assert.match(s.sent["start.patch"], /^\+two$/m);
		assert.deepEqual(JSON.parse(s.sent["start-files.json"]), { files: [{ path: "notes/new.md", base64: Buffer.from("new\n").toString("base64") }] });
		const tree = "/work/runs/a1-0f0f";
		assert.deepEqual(
			s.commands.map((command) => (command[0] === "node" ? [command[0], command[1], "<script>", ...command.slice(3)] : command)),
			[
				gitIn("-C", "/work/repo.git", "rev-parse", "--git-dir"),
				gitIn("-C", "/work/repo.git", "fetch", "/src", "+HEAD:refs/src/HEAD"),
				gitIn("-C", "/work/repo.git", "worktree", "add", "--detach", tree, head),
				gitIn("-C", tree, "apply", "-p1", "--binary", "--whitespace=nowarn", "/briefs/a1-0f0f/start.patch"),
				["node", "-e", "<script>", "/briefs/a1-0f0f/start-files.json", tree],
				gitIn("-C", tree, "add", "-A"),
				gitIn("-C", tree, "-c", "user.name=pstack", "-c", "user.email=pstack@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "--allow-empty", "-m", "pstack-start"),
				gitIn("-C", tree, "rev-parse", "HEAD"),
			],
		);
		// The tree in the volume is the checkout as it stands, committed as the run's start.
		const volumeTree = s.tree("a1-0f0f");
		assert.equal(readFileSync(join(volumeTree, "a.txt"), "utf8"), "one\ntwo\n");
		assert.equal(readFileSync(join(volumeTree, "notes", "new.md"), "utf8"), "new\n");
		assert.ok(!existsSync(join(volumeTree, "build.log")));
		assert.equal(s.must(volumeTree, "status", "--porcelain"), "");
		assert.equal(s.must(volumeTree, "log", "-1", "--format=%s").trim(), "pstack-start");
		// The briefs went once the container had them; the checkout is as it was.
		assert.ok(!existsSync(join(s.briefs, "a1-0f0f")));
		assert.equal(s.must(s.repo, "status", "--porcelain"), status);
		// A run folder outside the checkout has no place in the volume's tree.
		await assert.rejects(s.sandbox.startInPlace(s.repo, s.dir, "a2-0f0f"), { message: `${s.dir} is outside the sandbox` });
	} finally {
		s.done();
	}
});

test("a linked worktree session's in-place run starts from its own HEAD and dirty files, and its result applies there", async () => {
	const s = inPlace({ linked: true });
	try {
		const wt = s.session as string;
		const head = s.must(wt, "rev-parse", "HEAD").trim();
		assert.notEqual(head, s.must(s.repo, "rev-parse", "HEAD").trim());
		writeFileSync(join(wt, "a.txt"), "one\nsession\n");
		writeFileSync(join(wt, "notes.md"), "untracked in the session\n");
		writeFileSync(join(s.repo, "main-only.md"), "untracked in the main checkout\n");
		const mainStatus = s.must(s.repo, "status", "--porcelain");

		assert.equal(await s.sandbox.startInPlace(s.repo, wt, "l1-0000"), "/work/runs/l1-0000");
		// The session's branch comes from /src, never /src's HEAD; the tree starts at the session's commit.
		assert.deepEqual(s.commands.slice(1, 3), [
			gitIn("-C", "/work/repo.git", "fetch", "--no-tags", "/src", "+refs/heads/feature:refs/src/heads/feature"),
			gitIn("-C", "/work/repo.git", "worktree", "add", "--detach", "/work/runs/l1-0000", head),
		]);
		assert.ok(!s.commands.some((command) => command.includes("+HEAD:refs/src/HEAD")));
		const tree = s.tree("l1-0000");
		assert.equal(readFileSync(join(tree, "b.txt"), "utf8"), "feature\n");
		assert.equal(readFileSync(join(tree, "a.txt"), "utf8"), "one\nsession\n");
		assert.equal(readFileSync(join(tree, "notes.md"), "utf8"), "untracked in the session\n");
		assert.ok(!existsSync(join(tree, "main-only.md")), "the main checkout's files stay out");

		writeFileSync(join(tree, "c.txt"), "from the run\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "l1-0000"), [`Applied run l1-0000's changes to ${wt} (1 file).`]);
		assert.equal(readFileSync(join(wt, "c.txt"), "utf8"), "from the run\n");
		assert.ok(!existsSync(join(s.repo, "c.txt")));
		assert.equal(s.must(s.repo, "status", "--porcelain"), mainStatus, "the main checkout is as it was");
		// A run with its cwd in the main checkout still starts from the main checkout.
		assert.equal(await s.sandbox.startInPlace(s.repo, s.repo, "m1-0000"), "/work/runs/m1-0000");
		assert.ok(existsSync(join(s.tree("m1-0000"), "main-only.md")) && !existsSync(join(s.tree("m1-0000"), "b.txt")));
	} finally {
		s.done();
	}
});

test("untracked files over the export limits stop an in-place start, saying which", async () => {
	const s = inPlace();
	try {
		writeFileSync(join(s.repo, "big.bin"), Buffer.alloc(11 * 1024 * 1024));
		await assert.rejects(s.sandbox.startInPlace(s.repo, s.repo, "a1-0f0f"), {
			message: "the checkout's untracked files cannot all go into the container: big.bin (over 10 MiB). Commit them, add them to .gitignore, or run the task with worktree: true.",
		});
		rmSync(join(s.repo, "big.bin"));
		mkdirSync(join(s.repo, "many"));
		for (let i = 0; i < 2001; i++) writeFileSync(join(s.repo, "many", `f${i}.txt`), "x");
		await assert.rejects(s.sandbox.startInPlace(s.repo, s.repo, "a2-0f0f"), {
			message: "the checkout has 2001 untracked files, more than the 2000 that can go into the container. Commit them, add them to .gitignore, or run the task with worktree: true.",
		});
		assert.deepEqual(s.commands, [], "nothing ran in the container");
	} finally {
		s.done();
	}
});

test("two finishes of one in-place run never overlap, and the second brings nothing twice", async () => {
	const s = inPlace();
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "b.txt"), "bee\n");
		assert.deepEqual(await Promise.all([s.sandbox.finishInPlace(s.repo, "a1-1111"), s.sandbox.finishInPlace(s.repo, "a1-1111")]), [
			[`Applied run a1-1111's changes to ${s.repo} (1 file).`],
			["Run a1-1111 changed no files."],
		]);
	} finally {
		s.done();
	}
});

test("a run's tree comes back as a commit on its start, and the host applies the patch it makes from the two trees", async () => {
	const s = inPlace();
	try {
		writeFileSync(join(s.repo, "a.txt"), "one\ntwo\n");
		s.must(s.repo, "commit", "-q", "-am", "two");
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		const start = s.sandbox.startOf("a1-1111") as string;
		assert.match(start, /^[0-9a-f]{40}$/);
		// The agent's edits, in the volume; Pi's own files in /work are outside the run's tree.
		writeFileSync(join(s.tree("a1-1111"), "a.txt"), "one\ntwo\nthree\n");
		writeFileSync(join(s.tree("a1-1111"), "b.txt"), "bee\n");
		mkdirSync(join(s.work, ".pstack", "sessions"), { recursive: true });
		writeFileSync(join(s.work, ".pstack", "sessions", "x.jsonl"), "{}\n");
		s.commands.length = 0;
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (2 files).`]);
		assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "one\ntwo\nthree\n");
		assert.equal(readFileSync(join(s.repo, "b.txt"), "utf8"), "bee\n");
		const tree = "/work/runs/a1-1111";
		const made = s.commands.find((command) => command.includes("commit-tree")) as string[];
		assert.deepEqual(
			s.commands.filter((command) => !command.includes("inspect")),
			[
				gitIn("-C", tree, "add", "-A"),
				gitIn("-C", tree, "write-tree"),
				gitIn("-C", tree, "rev-parse", `${start}^{tree}`),
				gitIn("-C", tree, "-c", "user.name=pstack", "-c", "user.email=pstack@localhost", "-c", "commit.gpgsign=false", "commit-tree", made[made.indexOf("commit-tree") + 1], "-p", start, "-m", "pstack-result"),
				gitIn("-C", tree, "update-ref", "refs/pstack/result/a1-1111", s.must(s.repo, "rev-parse", "refs/pstack/runs/a1-1111").trim()),
				["mkdir", "-p", "/outbox/runs/a1-1111"],
				gitIn("-C", tree, "bundle", "create", "/outbox/runs/a1-1111/result.bundle", "refs/pstack/result/a1-1111", "--not", "--glob=refs/src/*"),
			],
		);
		assert.deepEqual(s.umasked, [["mkdir", "-p", "/outbox/runs/a1-1111"], gitIn("-C", tree, "bundle", "create", "/outbox/runs/a1-1111/result.bundle", "refs/pstack/result/a1-1111", "--not", "--glob=refs/src/*")], "only the outbox writes run with umask 000");
		// The host fetched the one commit, checked, under refs/pstack/, never a branch, a tag or FETCH_HEAD.
		const fetch = s.host.find((h) => h.args.includes("fetch")) as { args: string[] };
		assert.deepEqual([...fetch.args.slice(4, 10), fetch.args.at(-1)], ["-c", "fetch.fsckObjects=true", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "+refs/pstack/result/a1-1111:refs/pstack/unapplied/a1-1111"]);
		assert.ok(!(fetch.args.at(-2) as string).startsWith(s.outbox), "from the host's private copy");
		const result = s.must(s.repo, "rev-parse", "refs/pstack/runs/a1-1111").trim();
		assert.equal(s.must(s.repo, "rev-parse", `${result}^`).trim(), start);
		assert.equal(s.must(s.repo, "for-each-ref", "refs/pstack/unapplied/"), "", "an applied result moves to refs/pstack/runs/<id>");
		assert.equal(s.must(s.repo, "ls-tree", "-r", "--name-only", result), ".gitignore\na.txt\nb.txt\n", "Pi's session files are not in the result");
		assert.equal(s.must(s.repo, "branch", "--list"), "* main\n");
		// The host made the patch itself from the two commits, and applied it with an empty hooks folder of its own.
		assert.ok(s.host.some((h) => h.args[0] === "diff" && h.args.includes("--binary") && h.args.at(-2) === start && h.args.at(-1) === result));
		assert.equal(applies(s.host).length, 1);
		const apply = applies(s.host)[0] as { args: string[]; cwd: string };
		assert.equal(apply.cwd, s.repo);
		assert.deepEqual(apply.args.slice(0, 4), ["-c", "core.protectNTFS=true", "-c", "core.protectHFS=true"]);
		assert.match(apply.args[5], /^core\.hooksPath=/);
		assert.deepEqual([apply.args[4], ...apply.args.slice(6, -1)], ["-c", "apply", "-p1", "--whitespace=nowarn", "--binary"]);
		assert.ok(!existsSync(apply.args.at(-1) as string), "the private patch is gone");
		// The next finish diffs against the result.
		assert.equal(s.sandbox.startOf("a1-1111"), result);

		// The user takes back the first edit; the agent goes on. The second finish holds only the new edit.
		s.must(s.repo, "checkout", "--", "a.txt");
		writeFileSync(join(s.tree("a1-1111"), "c.txt"), "sea\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (1 file).`]);
		assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "one\ntwo\n");
		assert.equal(readFileSync(join(s.repo, "c.txt"), "utf8"), "sea\n");
		const second = s.must(s.repo, "rev-parse", "refs/pstack/runs/a1-1111").trim();
		assert.equal(s.must(s.repo, "rev-parse", `${second}^`).trim(), result);
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), ["Run a1-1111 changed no files."]);

		// A start given by a caller replaces the recorded one: it must be a full commit id in the run's tree.
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111", "main"), ["Could not bring run a1-1111's changes back: main is not a full commit id. Its work is in the volume at /work/runs/a1-1111."]);
		// Once a finish applied, the given start must be its result, the host's own record: the agent cannot pick the base.
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111", start), [
			`Could not bring run a1-1111's changes back: ${start} is not where its last applied finish left it, ${second} (refs/pstack/runs/a1-1111 in ${s.repo}). Its work is in the volume at /work/runs/a1-1111.`,
		]);
		writeFileSync(join(s.tree("a1-1111"), "d.txt"), "dee\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111", second), [`Applied run a1-1111's changes to ${s.repo} (1 file).`]);
		// Another session, with no start in memory, goes on from the host's record.
		writeFileSync(join(s.tree("a1-1111"), "e.txt"), "ee\n");
		const later = s.fresh();
		assert.deepEqual(await later.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (1 file).`]);
		assert.equal(readFileSync(join(s.repo, "e.txt"), "utf8"), "ee\n");
		assert.equal(later.startOf("a1-1111"), s.must(s.repo, "rev-parse", "refs/pstack/runs/a1-1111").trim());
		// Before any finish applied, a given start is one in its tree, such as its first.
		await s.sandbox.startInPlace(s.repo, s.repo, "a3-3333");
		const first = s.sandbox.startOf("a3-3333") as string;
		writeFileSync(join(s.tree("a3-3333"), "f.txt"), "eff\n");
		assert.deepEqual(await s.fresh().finishInPlace(s.repo, "a3-3333", "f".repeat(40)), [`Could not bring run a3-3333's changes back: ${"f".repeat(40)} is not a commit in its tree. Its work is in the volume at /work/runs/a3-3333.`]);
		assert.deepEqual(await s.fresh().finishInPlace(s.repo, "a3-3333", first), [`Applied run a3-3333's changes to ${s.repo} (1 file).`]);
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a2-2222"), ["Could not bring run a2-2222's changes back: its start is not recorded in this session. Its work is in the volume at /work/runs/a2-2222."]);
	} finally {
		s.done();
	}
});

test("a patch that does not apply as it is gets a three-way merge, and a conflict keeps the patch and the result and says where", async () => {
	const s = inPlace();
	try {
		writeFileSync(join(s.repo, "a.txt"), "1\n2\n3\n4\n5\n6\n7\n");
		s.must(s.repo, "commit", "-q", "-am", "seven");
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "a.txt"), "ONE\n2\n3\n4\n5\n6\n7\n");
		// The user commits an edit two lines on: inside the patch's context, outside its change.
		writeFileSync(join(s.repo, "a.txt"), "1\n2\nTHREE\n4\n5\n6\n7\n");
		s.must(s.repo, "commit", "-q", "-am", "three");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} with a three-way merge (1 file); git also staged these edits in your index.`]);
		assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "ONE\n2\nTHREE\n4\n5\n6\n7\n");
		assert.deepEqual(applies(s.host).map((h) => h.args.slice(6, -1)), [["apply", "-p1", "--whitespace=nowarn", "--binary"], ["apply", "-p1", "--whitespace=nowarn", "--3way", "--binary"]]);
		assert.ok(applies(s.host).every((h) => /^core\.hooksPath=/.test(h.args[5])));
		s.must(s.repo, "commit", "-q", "-am", "merged");

		// The user edits the line the run edits.
		await s.sandbox.startInPlace(s.repo, s.repo, "a2-2222");
		writeFileSync(join(s.tree("a2-2222"), "a.txt"), "uno\n2\nTHREE\n4\n5\n6\n7\n");
		writeFileSync(join(s.repo, "a.txt"), "eins\n2\nTHREE\n4\n5\n6\n7\n");
		const lines = await s.sandbox.finishInPlace(s.repo, "a2-2222");
		const kept = readdirSync(KEPT_DIR(s.home)).filter((name) => name.startsWith("pstack-0123456789ab-42-a2-2222-"));
		assert.equal(kept.length, 1);
		assert.equal(lines.length, 1);
		assert.match(lines[0], /^Run a2-2222's changes did not apply cleanly to /);
		assert.ok(lines[0].endsWith(`The whole patch is kept at ${join(KEPT_DIR(s.home), kept[0])}, and the result at refs/pstack/unapplied/a2-2222.`), lines[0]);
		assert.match(readFileSync(join(KEPT_DIR(s.home), kept[0]), "utf8"), /^\+uno$/m);
		assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "eins\n2\nTHREE\n4\n5\n6\n7\n", "the user's edit stays");
		const start = s.must(s.repo, "rev-parse", "refs/pstack/unapplied/a2-2222^").trim();
		assert.equal(s.sandbox.startOf("a2-2222"), start, "a failed apply leaves the start where it was");
		assert.equal(s.must(s.repo, "for-each-ref", "refs/pstack/runs/a2-2222"), "", "and no applied result is recorded");

		// A run that changed nothing applies nothing.
		await s.sandbox.startInPlace(s.repo, s.repo, "a3-3333");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a3-3333"), ["Run a3-3333 changed no files."]);
	} finally {
		s.done();
	}
});

test("a result that touches hooks, git, editor, agent, Pi or pstack settings is refused, keeping the result", async () => {
	const s = inPlace({ hooksPath: "tools/hooks" });
	try {
		mkdirSync(join(s.repo, ".pi", "pstack"), { recursive: true });
		writeFileSync(join(s.repo, ".pi", "pstack", "workflow.json"), "{}\n");
		s.must(s.repo, "add", "-A");
		s.must(s.repo, "commit", "-q", "-m", "workflow");
		const before = s.must(s.repo, "status", "--porcelain");
		// One path per entry of each family (git's own folder cannot be in a work tree), then the ones named by hand.
		const families = [
			...DENIED_PATHS.folders.filter((folder) => folder !== ".git").map((folder) => `${folder}/x`),
			...DENIED_PATHS.names,
			...DENIED_PATHS.prefixes.map((prefix) => (prefix.endsWith(".") ? `${prefix}js` : `${prefix}.json`)),
			...DENIED_PATHS.paths,
		];
		const named = [
			".Husky/pre-push",
			"tools/hooks/pre-push",
			"TOOLS/Hooks/pre-push",
			"src/.gitattributes",
			"lefthook.yml",
			"lefthook.yaml",
			"lefthook.toml",
			"lefthook.json",
			"lefthook-local.yml",
			".lefthook.toml",
			".lefthook-local.json",
			".config/lefthook.yml",
			".huskyrc",
			".huskyrc.js",
			"husky.config.js",
			".overcommit.yml",
			".lintstagedrc",
			"lint-staged.config.mjs",
			".claude/settings.json",
			".cursor/rules/x.mdc",
			".idea/workspace.xml",
			".pre-commit-config.yaml",
			// Unicode case folding, as a case-insensitive file system does: long s, and the fi ligature.
			".hu\u017Fky/pre-commit",
			// And HFS+'s ignored zero-width characters.
			".hus\u200Cky/pre-commit",
			"lint-staged.con\uFB01g.js",
			// Context files Pi loads from the cwd and every folder above it, and Pi's project skills.
			"AGENTS.md",
			"docs/Agents.md",
			"AGENTS.override.md",
			"CLAUDE.md",
			"packages/web/claude.md",
			".agents/skills/x/SKILL.md",
			".git-hooks/pre-commit",
			".github/copilot-instructions.md",
			".cursorrules",
			".windsurfrules",
			// NTFS upcases the dotless i to I, so .g\u0131thooks is .githooks there.
			".g\u0131thooks/pre-push",
		];
		const id = "a1-0000";
		await s.sandbox.startInPlace(s.repo, s.repo, id);
		writeFileSync(join(s.tree(id), "ok.txt"), "x\n");
		// The same tree throughout: a refused finish leaves the start where it was, so each finish holds one denied path.
		for (const file of [...families, ...named]) {
			const at = join(s.tree(id), file);
			mkdirSync(join(at, ".."), { recursive: true });
			writeFileSync(at, "x\n");
			const lines = await s.sandbox.finishInPlace(s.repo, id);
			assert.equal(lines.length, 1, file);
			assert.match(lines[0], new RegExp(`^Run ${id}'s changes were not applied: they touch `), file);
			// git on a case-insensitive disk may list a path in the case its index knew it by.
			assert.ok(lines[0].toLowerCase().includes(file.toLowerCase()) && lines[0].includes(`It is kept at refs/pstack/unapplied/${id} in ${s.repo}.`), lines[0]);
			rmSync(at);
			// Its emptied folders too: on a case-insensitive disk a folder left behind would take the next case's name.
			for (let folder = join(at, ".."); folder !== s.tree(id) && readdirSync(folder).length === 0; folder = join(folder, "..")) rmSync(folder, { recursive: true });
		}
		// Pi's workflow taken away, or moved: a deletion is a change to it too.
		for (const [run, move] of [["d1-0000", false], ["d2-0000", true]] as const) {
			await s.sandbox.startInPlace(s.repo, s.repo, run);
			const file = join(s.tree(run), ".pi", "pstack", "workflow.json");
			if (move) writeFileSync(join(s.tree(run), "workflow.json"), readFileSync(file));
			rmSync(file);
			const lines = await s.sandbox.finishInPlace(s.repo, run);
			assert.ok(lines[0].startsWith(`Run ${run}'s changes were not applied: they touch .pi/pstack/workflow.json`), lines[0]);
		}
		assert.deepEqual(applies(s.host), [], "git apply never ran");
		assert.equal(s.must(s.repo, "status", "--porcelain"), before, "the checkout is as it was");
		assert.equal(s.sandbox.startOf(id), s.must(s.repo, "rev-parse", `refs/pstack/unapplied/${id}^`).trim(), "the start never moved");
	} finally {
		s.done();
	}
});

test("the host pins the patch's path prefixes, whatever the user's diff config says", async () => {
	for (const settings of [[["diff.noprefix", "true"]], [["diff.srcPrefix", "deep/er/"], ["diff.dstPrefix", "deep/er/"]], [["diff.mnemonicPrefix", "true"]]]) {
		const s = inPlace({ hooksPath: "tools/hooks" });
		const shown = settings.map(([key, value]) => `${key}=${value}`).join(" ");
		try {
			// In the checkout's own config, which the host's git calls read.
			for (const [key, value] of settings) s.must(s.repo, "config", key, value);
			writeFileSync(join(s.repo, "a.txt"), "one\ntwo\n");
			await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
			assert.equal(readFileSync(join(s.tree("a1-1111"), "a.txt"), "utf8"), "one\ntwo\n", `start.patch went to a.txt with ${shown}`);
			// A path one folder above the hooks folder: it must land where git listed it, never one component shorter.
			mkdirSync(join(s.tree("a1-1111"), "x", "tools", "hooks"), { recursive: true });
			writeFileSync(join(s.tree("a1-1111"), "x", "tools", "hooks", "pre-commit"), "#!/bin/sh\n");
			writeFileSync(join(s.tree("a1-1111"), "a.txt"), "one\ntwo\nthree\n");
			assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (2 files).`], shown);
			assert.equal(readFileSync(join(s.repo, "x", "tools", "hooks", "pre-commit"), "utf8"), "#!/bin/sh\n", shown);
			assert.ok(!existsSync(join(s.repo, "tools")), `nothing was written in the hooks folder with ${shown}`);
			assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "one\ntwo\nthree\n", shown);
			const apply = applies(s.host)[0] as { args: string[] };
			assert.deepEqual(apply.args.slice(6, -1), ["apply", "-p1", "--whitespace=nowarn", "--binary"]);
			assert.ok(s.host.filter((h) => h.args.includes("--binary") && h.args[0] === "diff").every((h) => h.args.includes("--src-prefix=a/") && h.args.includes("--dst-prefix=b/")));
			// And the hooks folder itself is refused.
			mkdirSync(join(s.tree("a1-1111"), "tools", "hooks"), { recursive: true });
			writeFileSync(join(s.tree("a1-1111"), "tools", "hooks", "pre-commit"), "#!/bin/sh\n");
			assert.match((await s.sandbox.finishInPlace(s.repo, "a1-1111"))[0], /^Run a1-1111's changes were not applied: they touch tools\/hooks\/pre-commit/, shown);
		} finally {
			s.done();
		}
	}
});

test("a run's result bundle over the cap is not read, and says where the work is", async () => {
	const s = inPlace({ bundle: (_tree, output) => writeFileSync(output, Buffer.alloc(CAPS.total + 1)) });
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "ok.txt"), "x\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Could not bring run a1-1111's changes back: its result bundle is over ${CAPS.total} bytes. Its work is in the volume at /work/runs/a1-1111.`]);
		assert.ok(!s.host.some((h) => h.args.includes("fetch")), "git never read it");
	} finally {
		s.done();
	}
});

test("uncommitted changes that make a start patch over the cap stop an in-place start", async () => {
	const s = inPlace();
	try {
		writeFileSync(join(s.repo, "big.bin"), "small\n");
		s.must(s.repo, "add", "big.bin");
		s.must(s.repo, "commit", "-q", "-m", "big");
		// Random bytes do not compress, and base85 makes them a quarter bigger.
		writeFileSync(join(s.repo, "big.bin"), randomBytes(44 * 1024 * 1024));
		await assert.rejects(s.sandbox.startInPlace(s.repo, s.repo, "a1-1111"), (error: Error) => {
			assert.match(error.message, new RegExp(`^the checkout's uncommitted changes make a \\d+-byte patch, more than the ${CAPS.total} bytes that can go into the container\\. Commit them, or run the task with worktree: true\\.$`));
			return true;
		});
		assert.ok(!s.commands.some((command) => command.includes("worktree")), "no tree was made");
		assert.ok(!existsSync(join(s.briefs, "a1-1111")), "the briefs went");
	} finally {
		s.done();
	}
});

test("a link or submodule in a result, or a path that is a link in the checkout, is refused and nothing is read through it", async () => {
	let craft: (tree: string, start: string) => string = (_tree, _start) => "";
	const s = inPlace({ result: (tree, start) => craft(tree, start) });
	try {
		const outside = join(s.dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "hosts.yml"), "token: secret\n");
		const cases: [string, (tree: string, start: string) => string, string][] = [
			["a link added", (tree, start) => s.craft(tree, start, [["100644", "ok.txt", "x\n"], ["120000", "link", join(outside, "hosts.yml")]]), "link"],
			["a submodule added", (tree, start) => s.craft(tree, start, [["160000", "sub", s.must(s.repo, "rev-parse", "HEAD").trim()]]), "sub"],
		];
		for (const [i, [name, make, named]] of cases.entries()) {
			const id = `a${i}-0000`;
			craft = make;
			await s.sandbox.startInPlace(s.repo, s.repo, id);
			writeFileSync(join(s.tree(id), "ok.txt"), "x\n");
			const lines = await s.sandbox.finishInPlace(s.repo, id);
			assert.ok(lines[0].startsWith(`Run ${id}'s changes were not applied: they touch ${named}`), `${name}: ${lines[0]}`);
		}
		// A tracked link retargeted: a start (given by the caller) that holds a link, and a result that changes it.
		craft = (tree, start) => s.craft(tree, start, [["120000", "l", "new"]]);
		await s.sandbox.startInPlace(s.repo, s.repo, "a2-0000");
		const withLink = s.craft(s.tree("a2-0000"), s.sandbox.startOf("a2-0000") as string, [["120000", "l", "old"]]);
		writeFileSync(join(s.tree("a2-0000"), "ok.txt"), "x\n");
		const lines = await s.sandbox.finishInPlace(s.repo, "a2-0000", withLink);
		assert.ok(lines[0].startsWith("Run a2-0000's changes were not applied: they touch l:"), lines[0]);

		// A folder that is a link in the checkout now: a write through it would land outside.
		craft = (_tree, _start) => "";
		const plain = inPlace();
		try {
			await plain.sandbox.startInPlace(plain.repo, plain.repo, "a3-0000");
			mkdirSync(join(plain.tree("a3-0000"), "docs"));
			writeFileSync(join(plain.tree("a3-0000"), "docs", "x.md"), "x\n");
			symlinkSync(outside, join(plain.repo, "docs"), "junction");
			const linked = await plain.sandbox.finishInPlace(plain.repo, "a3-0000");
			assert.ok(linked[0].startsWith("Run a3-0000's changes were not applied: they touch docs/x.md"), linked[0]);
			assert.ok(!existsSync(join(outside, "x.md")));
			assert.deepEqual(applies(plain.host), []);
		} finally {
			plain.done();
		}
		assert.deepEqual(applies(s.host), [], "git apply never ran");
		assert.equal(s.must(s.repo, "status", "--porcelain", "--ignored"), "", "nothing reached the checkout, the outside file included");
		assert.equal(readFileSync(join(outside, "hosts.yml"), "utf8"), "token: secret\n");
	} finally {
		s.done();
	}
});

test("NTFS stream names and HFS-ignorable characters cannot hide a denied path, whatever the user's core.protect settings", async () => {
	let craft: (tree: string, start: string) => string = () => "";
	const s = inPlace({ result: (tree, start) => craft(tree, start) });
	try {
		// The user turned git's own protection off; the host's applies and fetch turn it back on.
		s.must(s.repo, "config", "core.protectNTFS", "false");
		s.must(s.repo, "config", "core.protectHFS", "false");
		const files = [".git::$INDEX_ALLOCATION/hooks/pre-commit", ".husky::$INDEX_ALLOCATION/pre-commit", ".husky:stream/pre-commit", ".hus\u200Cky/pre-commit", "\uFEFF.githooks/pre-push"];
		for (const [i, file] of files.entries()) {
			const id = `a${i}-0000`;
			// Built the way git allows, with its protection off in the run's tree.
			craft = (tree, start) => {
				s.must(tree, "config", "core.protectNTFS", "false");
				s.must(tree, "config", "core.protectHFS", "false");
				return s.craft(tree, start, [["100644", "ok.txt", "x\n"], ["100755", file, "#!/bin/sh\n"]]);
			};
			await s.sandbox.startInPlace(s.repo, s.repo, id);
			writeFileSync(join(s.tree(id), "ok.txt"), "x\n");
			const lines = await s.sandbox.finishInPlace(s.repo, id);
			assert.equal(lines.length, 1, file);
			// git's fsck refuses a .git stream name at fetch; the rest the host's own list refuses.
			if (file.startsWith(".git:")) assert.match(lines[0], /^Could not bring run a0-0000's changes back: git fetch of its result failed: /, lines[0]);
			else assert.ok(lines[0].startsWith(`Run ${id}'s changes were not applied: they touch ${file}`), `${file}: ${lines[0]}`);
		}
		const fetch = s.host.find((h) => h.args.includes("fetch")) as { args: string[] };
		assert.deepEqual(fetch.args.slice(0, 6), ["-c", "core.protectNTFS=true", "-c", "core.protectHFS=true", "-c", "fetch.fsckObjects=true"]);
		assert.deepEqual(applies(s.host), [], "git apply never ran");
		assert.ok(!existsSync(join(s.repo, ".git", "hooks", "pre-commit")) && !existsSync(join(s.repo, ".husky")) && !existsSync(join(s.repo, "ok.txt")));
	} finally {
		s.done();
	}
});

test("the host applies a run's lines as they are, whatever apply.whitespace says", async () => {
	for (const setting of ["fix", "error"]) {
		const s = inPlace();
		try {
			s.must(s.repo, "config", "apply.whitespace", setting);
			await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
			writeFileSync(join(s.tree("a1-1111"), "a.txt"), "one\ntrailing   \n");
			assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (1 file).`], setting);
			assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "one\ntrailing   \n", setting);
		} finally {
			s.done();
		}
	}
});

test("a run a new process adopts from its record brings its work back to its checkout; after an applied finish the host's record wins", async () => {
	const s = inPlace({ linked: true });
	try {
		const wt = s.session as string;
		await s.sandbox.startInPlace(s.repo, wt, "l5-5555");
		const start = s.sandbox.startOf("l5-5555") as string;
		assert.equal(s.sandbox.checkoutOf("l5-5555"), wt);
		writeFileSync(join(s.tree("l5-5555"), "x.txt"), "ex\n");

		// A new process knows nothing of the run until it adopts the record.
		const next = s.fresh();
		assert.deepEqual(await next.finishInPlace(s.repo, "l5-5555"), ["Could not bring run l5-5555's changes back: its start is not recorded in this session. Its work is in the volume at /work/runs/l5-5555."]);
		next.adoptRun("l5-5555", start, wt);
		assert.deepEqual(await next.finishInPlace(s.repo, "l5-5555"), [`Applied run l5-5555's changes to ${wt} (1 file).`]);
		assert.equal(readFileSync(join(wt, "x.txt"), "utf8"), "ex\n");
		assert.ok(!existsSync(join(s.repo, "x.txt")), "into the recorded checkout, not the main one");
		const first = s.must(wt, "rev-parse", "refs/pstack/runs/l5-5555").trim();

		// Another process adopts the same record, whose start is now behind: the applied result is the base, so only the new edit comes.
		writeFileSync(join(s.tree("l5-5555"), "y.txt"), "why\n");
		const later = s.fresh();
		later.adoptRun("l5-5555", start, wt);
		assert.deepEqual(await later.finishInPlace(s.repo, "l5-5555"), [`Applied run l5-5555's changes to ${wt} (1 file).`]);
		assert.equal(readFileSync(join(wt, "y.txt"), "utf8"), "why\n");
		const second = s.must(wt, "rev-parse", "refs/pstack/runs/l5-5555").trim();
		assert.equal(s.must(wt, "rev-parse", `${second}^`).trim(), first);
		// Its memory moved on with the applied finish: the old start is refused now, the current one is taken again.
		assert.throws(() => later.adoptRun("l5-5555", start, wt), /already known in this session/);
		later.adoptRun("l5-5555", second, wt);
	} finally {
		s.done();
	}
});

test("adoptRun refuses a bad run id, start or checkout, and another checkout for a run it knows", () => {
	const sandbox = new ContainerSandbox(config(), running(() => ({ code: 0, stdout: "" }), []));
	const sha = "0123456789abcdef0123456789abcdef01234567";
	assert.throws(() => sandbox.adoptRun("../a1", sha, "/host/repo"), { message: "../a1 is not a valid run id" });
	assert.throws(() => sandbox.adoptRun("a1-0123abcd", sha.toUpperCase(), "/host/repo"), /is not a full commit id/);
	assert.throws(() => sandbox.adoptRun("a1-0123abcd", "main", "/host/repo"), /is not a full commit id/);
	assert.throws(() => sandbox.adoptRun("a1-0123abcd", sha, "repo"), { message: "repo is not an absolute path" });
	sandbox.adoptRun("a1-0123abcd", sha, "/host/repo");
	sandbox.adoptRun("a1-0123abcd", sha, "/host/repo");
	assert.throws(() => sandbox.adoptRun("a1-0123abcd", sha, "/host/other"), /already known in this session/);
	assert.equal(sandbox.startOf("a1-0123abcd"), sha);
	assert.equal(sandbox.checkoutOf("a1-0123abcd"), "/host/repo");
});

test("a run id used again starts afresh: the old run's record is not its base", async () => {
	const s = inPlace();
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "b.txt"), "bee\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (1 file).`]);
		s.must(s.repo, "add", "-A");
		s.must(s.repo, "commit", "-q", "-m", "took b");
		s.must(s.repo, "update-ref", "refs/pstack/unapplied/a1-1111", "HEAD");
		// A new volume holds a new run by the same id.
		rmSync(s.tree("a1-1111"), { recursive: true, force: true });
		const later = s.fresh();
		await later.startInPlace(s.repo, s.repo, "a1-1111");
		assert.equal(s.must(s.repo, "for-each-ref", "refs/pstack/"), "", "both old refs are gone");
		const start = later.startOf("a1-1111") as string;
		writeFileSync(join(s.tree("a1-1111"), "c.txt"), "sea\n");
		assert.deepEqual(await later.finishInPlace(s.repo, "a1-1111"), [`Applied run a1-1111's changes to ${s.repo} (1 file).`]);
		assert.equal(s.must(s.repo, "rev-parse", "refs/pstack/runs/a1-1111^").trim(), start, "the new run's result is on its own start");
		assert.equal(readFileSync(join(s.repo, "c.txt"), "utf8"), "sea\n");
	} finally {
		s.done();
	}
});

test("an applied result the host cannot record leaves the start where it was, and says so", async () => {
	const s = inPlace();
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		const start = s.sandbox.startOf("a1-1111") as string;
		writeFileSync(join(s.tree("a1-1111"), "b.txt"), "bee\n");
		// git's lock on the record's ref makes update-ref fail.
		mkdirSync(join(s.repo, ".git", "refs", "pstack", "runs"), { recursive: true });
		writeFileSync(join(s.repo, ".git", "refs", "pstack", "runs", "a1-1111.lock"), "");
		const lines = await s.sandbox.finishInPlace(s.repo, "a1-1111");
		assert.equal(lines.length, 2);
		assert.equal(lines[0], `Applied run a1-1111's changes to ${s.repo} (1 file).`);
		assert.ok(lines[1].startsWith("pstack could not record the new start of run a1-1111 at refs/pstack/runs/a1-1111: "), lines[1]);
		assert.ok(lines[1].endsWith(`Its next finish starts from ${start} again, so it brings these edits again; its result is at refs/pstack/unapplied/a1-1111.`), lines[1]);
		assert.equal(s.sandbox.startOf("a1-1111"), start, "memory and the record agree");
		assert.equal(s.must(s.repo, "for-each-ref", "refs/pstack/runs/"), "");
		assert.notEqual(s.must(s.repo, "for-each-ref", "refs/pstack/unapplied/a1-1111"), "");
	} finally {
		s.done();
	}
});

test("a record that is not a commit is refused, not read as missing", async () => {
	const s = inPlace();
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "b.txt"), "bee\n");
		s.must(s.repo, "update-ref", "refs/pstack/runs/a1-1111", s.must(s.repo, "rev-parse", "HEAD:a.txt").trim());
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), [
			`Could not bring run a1-1111's changes back: its record refs/pstack/runs/a1-1111 in ${s.repo} is not a commit. Its work is in the volume at /work/runs/a1-1111.`,
		]);
		assert.ok(!existsSync(join(s.repo, "b.txt")));
	} finally {
		s.done();
	}
});

test("a result that is not one commit on its start, or a bundle with other refs or tags, brings nothing in", async () => {
	let craft: (tree: string, start: string, made: string) => string = (_tree, _start, made) => made;
	const real = (tree: string, output: string, ...refs: string[]) => s.must(tree, "bundle", "create", output, ...refs);
	// The container's own bundle, for the run whose result folder `output` is in.
	const refsOf = (output: string) => [`refs/pstack/result/${output.split(/[\\/]/).at(-2)}`, "^refs/src/HEAD"];
	let bundle: ((tree: string, output: string) => void) | undefined;
	const s = inPlace({ result: (tree, start, made) => craft(tree, start, made), bundle: (tree, output) => (bundle ? bundle(tree, output) : real(tree, output, ...refsOf(output))) });
	try {
		// A parent that is not the start: the start's own parent.
		craft = (tree, start) => s.craft(tree, `${start}^`, [["100644", "evil.txt", "x\n"]]);
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-0000");
		writeFileSync(join(s.tree("a1-0000"), "ok.txt"), "x\n");
		const start = s.sandbox.startOf("a1-0000") as string;
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-0000"), [
			`Run a1-0000's result was not applied: it is not one commit on its start ${start}. It is kept at refs/pstack/unapplied/a1-0000 in ${s.repo}. Its work is in the volume at /work/runs/a1-0000.`,
		]);
		// Two parents, the start one of them.
		craft = (tree, start, made) => s.must(tree, "commit-tree", `${made}^{tree}`, "-p", start, "-p", `${start}^`, "-m", "merge").trim();
		await s.sandbox.startInPlace(s.repo, s.repo, "a2-0000");
		writeFileSync(join(s.tree("a2-0000"), "ok.txt"), "x\n");
		assert.match((await s.sandbox.finishInPlace(s.repo, "a2-0000"))[0], /^Run a2-0000's result was not applied: it is not one commit on its start /);

		// A bundle of other refs and a tag, without the result: none of it reaches the host's refs.
		craft = (_tree, _start, made) => made;
		bundle = (tree, output) => {
			s.must(tree, "update-ref", "refs/heads/main", "refs/pstack/result/a3-0000");
			s.must(tree, "tag", "v9", "refs/pstack/result/a3-0000");
			s.must(tree, "update-ref", "refs/pstack/result/a3-0000", "refs/src/HEAD");
			real(tree, output, "refs/heads/main", "refs/tags/v9", "refs/pstack/result/a3-0000", "^refs/src/HEAD");
		};
		await s.sandbox.startInPlace(s.repo, s.repo, "a3-0000");
		writeFileSync(join(s.tree("a3-0000"), "ok.txt"), "x\n");
		const head = s.must(s.repo, "rev-parse", "HEAD").trim();
		const lines = await s.sandbox.finishInPlace(s.repo, "a3-0000");
		assert.deepEqual(lines, ["Could not bring run a3-0000's changes back: git fetch of its result failed: fatal: couldn't find remote ref refs/pstack/result/a3-0000. Its work is in the volume at /work/runs/a3-0000."]);
		assert.equal(s.must(s.repo, "rev-parse", "HEAD").trim(), head);
		assert.equal(s.must(s.repo, "tag", "--list"), "");
		assert.deepEqual(s.must(s.repo, "for-each-ref", "--format=%(refname)").trim().split("\n").filter((ref) => !ref.startsWith("refs/pstack/")), ["refs/heads/main"]);

		assert.deepEqual(applies(s.host), [], "git apply never ran");
		assert.ok(!existsSync(join(s.repo, "ok.txt")) && !existsSync(join(s.repo, "evil.txt")));
	} finally {
		s.done();
	}
});

test("a link planted at the bundle or on its way is refused, never followed", async () => {
	let plant = (_output: string) => {};
	const s = inPlace({ bundle: (_tree, output) => plant(output) });
	try {
		const target = join(s.dir, "host-folder");
		mkdirSync(join(target, "a2-2222"), { recursive: true });
		writeFileSync(join(target, "a2-2222", "result.bundle"), "not a bundle");
		plant = (output) => symlinkSync(target, output, "junction");
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "ok.txt"), "x\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a1-1111"), ["Could not bring run a1-1111's changes back: its result bundle is not a plain file. Its work is in the volume at /work/runs/a1-1111."]);
		assert.ok(lstatSync(join(s.outbox, "runs", "a1-1111", "result.bundle")).isSymbolicLink(), "the planted link is left alone");

		// The run folders themselves are a link to a host folder.
		rmSync(join(s.outbox, "runs"), { recursive: true, force: true });
		symlinkSync(target, join(s.outbox, "runs"), "junction");
		plant = () => {};
		await s.sandbox.startInPlace(s.repo, s.repo, "a2-2222");
		writeFileSync(join(s.tree("a2-2222"), "ok.txt"), "x\n");
		assert.deepEqual(await s.sandbox.finishInPlace(s.repo, "a2-2222"), ["Could not bring run a2-2222's changes back: its result bundle is not a plain file. Its work is in the volume at /work/runs/a2-2222."]);
		assert.equal(readFileSync(join(target, "a2-2222", "result.bundle"), "utf8"), "not a bundle");
		assert.ok(!s.host.some((h) => h.args.includes("fetch")), "git never read it");
	} finally {
		s.done();
	}
});

test("an engine lost while a run's result is made throws SandboxPaused saying where its work is", async () => {
	let alive = true;
	const s = inPlace({ alive: () => alive });
	try {
		await s.sandbox.startInPlace(s.repo, s.repo, "a1-1111");
		writeFileSync(join(s.tree("a1-1111"), "ok.txt"), "x\n");
		alive = false;
		await assert.rejects(s.sandbox.finishInPlace(s.repo, "a1-1111"), (error: Error) => {
			assert.equal(error.name, "SandboxPaused");
			assert.ok(error.message.startsWith("the docker engine stopped answering"), error.message);
			assert.ok(error.message.endsWith("Run a1-1111's changes were not applied; they are in the volume at /work/runs/a1-1111."), error.message);
			return true;
		});
		assert.ok(!existsSync(join(s.repo, "ok.txt")));
		assert.equal(s.sandbox.startOf("a1-1111")?.length, 40, "the start stays for the next finish");
	} finally {
		s.done();
	}
});

// ---- saved sessions and run trees ----

test("ContainerSandbox.sessionFile is /work/.pstack/sessions/<id>.jsonl, and the container makes that folder once when it starts", async () => {
	let clock = 1_000;
	const calls: Call[] = [];
	let up = false;
	const sandbox = new ContainerSandbox(
		config(),
		fakeRun((call) => {
			if (call.args[1] === "inspect") return up ? { code: 0, stdout: "true\n" } : { code: 1, stdout: "" };
			if (call.args[0] === "run") up = true;
			return { code: 0, stdout: "" };
		}, calls),
		() => clock,
	);
	assert.equal(sandbox.sessionFile("/host/repo", "a7"), "/work/.pstack/sessions/a7.jsonl");
	assert.equal(calls.length, 0, "a pure path: no engine call");
	assert.throws(() => sandbox.sessionFile("/host/repo", "../a7"), { message: "../a7 is not a valid run id" });
	await sandbox.ensureStarted();
	clock += 60_000;
	await sandbox.ensureStarted();
	assert.equal(calls.filter((c) => c.args.join(" ") === sessionsDir.join(" ")).length, 1);
});

test("a container that cannot make its sessions folder is removed, so the next start makes it again", async () => {
	const calls: Call[] = [];
	let tries = 0;
	const sandbox = new ContainerSandbox(
		config(),
		fakeRun((call) => {
			if (call.args[1] === "inspect") return { code: 1, stdout: "" };
			if (call.args.includes("/work/.pstack/sessions")) return ++tries === 1 ? { code: 1, stdout: "", stderr: "mkdir: Permission denied\n" } : { code: 0, stdout: "" };
			return { code: 0, stdout: "id\n" };
		}, calls),
	);
	await assert.rejects(sandbox.ensureStarted(), { message: "Could not make the sessions folder in container pstack-0123456789ab-42: mkdir: Permission denied" });
	assert.deepEqual(calls.map((c) => c.args), [inspect, runArgs(config()), setup, sessionsDir, ["rm", "-f", "pstack-0123456789ab-42"]]);
	await sandbox.ensureStarted();
	assert.equal(tries, 2);
});

test("a lost container's sessionFile throws SandboxPaused", async () => {
	const sandbox = new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? DOWN : { code: 1, stdout: "" }), []));
	await assert.rejects(sandbox.ensureStarted());
	await assert.rejects(sandbox.git(["status"], "/work"), SandboxPaused);
	assert.throws(() => sandbox.sessionFile("/host/repo", "a1"), SandboxPaused);
});

test("sessionExists tests the file and removeSession removes only it, both in the container", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), running((call) => (inContainer(call)[0] === "test" && inContainer(call)[2].endsWith("a1.jsonl") ? { code: 0, stdout: "" } : { code: call.args.includes("test") ? 1 : 0, stdout: "" }), calls));
	assert.equal(await sandbox.sessionExists("/host/repo", "a1"), true);
	assert.equal(await sandbox.sessionExists("/host/repo", "a2"), false);
	await sandbox.removeSession("/host/repo", "a1");
	assert.deepEqual(calls.map(inContainer), [
		["test", "-f", "/work/.pstack/sessions/a1.jsonl"],
		["test", "-f", "/work/.pstack/sessions/a2.jsonl"],
		["rm", "-f", "/work/.pstack/sessions/a1.jsonl"],
	]);
	await assert.rejects(sandbox.removeSession("/host/repo", "a1/../x"), { message: "a1/../x is not a valid run id" });
});

test("removeRun removes the run's tree from the clone, and its folder when git cannot", async () => {
	const calls: Call[] = [];
	let removable = true;
	const sandbox = new ContainerSandbox(
		config(),
		running((call) => (inContainer(call).includes("remove") && !removable ? { code: 128, stdout: "", stderr: "fatal: not a working tree\n" } : { code: 0, stdout: "" }), calls),
	);
	await sandbox.removeRun("a1-0123abcd");
	assert.deepEqual(calls.map(inContainer), [gitIn("-C", "/work/repo.git", "worktree", "remove", "--force", "/work/runs/a1-0123abcd")]);
	calls.length = 0;
	removable = false;
	await sandbox.removeRun("a2-0123abcd");
	assert.deepEqual(calls.map(inContainer), [
		gitIn("-C", "/work/repo.git", "worktree", "remove", "--force", "/work/runs/a2-0123abcd"),
		["rm", "-rf", "/work/runs/a2-0123abcd"],
		gitIn("-C", "/work/repo.git", "worktree", "prune"),
	]);
	await assert.rejects(sandbox.removeRun(".."), { message: ".. is not a valid run id" });
});
