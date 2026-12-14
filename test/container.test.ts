import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ContainerConfig, ContainerSandbox, execArgs, repoHash, runArgs, sandboxEnv } from "../extensions/pstack/container.ts";
import { type ExecLike, defaultExec } from "../extensions/pstack/engine.ts";

const home = join(tmpdir(), "home-x");
const config = (over: Partial<ContainerConfig> = {}): ContainerConfig => ({
	engine: "docker",
	enginePath: "/usr/bin/docker",
	image: "pstack-agent:abc",
	name: "pstack-0123456789ab-42",
	repoHash: "0123456789ab",
	mainRoot: join(home, "code", "repo"),
	outbox: join(home, ".pi", "agent", "pstack", "outbox", "0123456789ab"),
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

test("runArgs carries every required flag and no forbidden one", () => {
	const args = runArgs(config());
	const joined = args.join(" ");
	assert.deepEqual(args.slice(0, 4), ["run", "-d", "--name", "pstack-0123456789ab-42"]);
	for (const flag of ["--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--tmpfs /tmp", "--tmpfs /home/agent"]) {
		assert.ok(joined.includes(flag), flag);
	}
	const mounts = valuesOf(args, "--mount");
	assert.ok(mounts.includes("type=volume,src=pstack-cache,dst=/cache"));
	assert.ok(mounts.includes("type=volume,src=pstack-repo-0123456789ab,dst=/work"));
	assert.ok(mounts.includes(`type=bind,src=${config().mainRoot},dst=/src,readonly`));
	assert.ok(mounts.includes(`type=bind,src=${config().outbox},dst=/outbox`));
	assert.ok(mounts.includes(`type=bind,src=${config().readOnly[0].host},dst=/roles/user,readonly`));
	assert.deepEqual(valuesOf(args, "-e"), ["HOME=/home/agent", "npm_config_cache=/cache/npm", "PSTACK_IN_SANDBOX=1"]);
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
});

test("no mount reaches the home folder except the listed ones", () => {
	const c = config();
	const args = runArgs(c);
	const listed = [c.mainRoot, c.outbox, ...c.readOnly.map((r) => r.host)];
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

test("runCommand sends the keys through the engine's environment, never its arguments", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config({ keys: { ANTHROPIC_API_KEY: "sk-ant-secret-value", OPENAI_API_KEY: "sk-openai-secret" } }), running(() => ({ code: 0, stdout: "" }), calls));
	await sandbox.runCommand("echo hi", "/src", 1000);
	const [call] = calls;
	for (const secret of ["sk-ant-secret-value", "sk-openai-secret"]) {
		assert.ok(!call.args.some((a) => a.includes(secret)), secret);
	}
	assert.equal(call.env?.ANTHROPIC_API_KEY, "sk-ant-secret-value");
	assert.equal(call.env?.OPENAI_API_KEY, "sk-openai-secret");
	assert.equal(call.env?.PSTACK_IN_SANDBOX, "1");
	assert.ok(call.args.includes("ANTHROPIC_API_KEY"));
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

test("status names the engine, and the tools that run outside", () => {
	assert.equal(new ContainerSandbox(config(), defaultExec).status(), "isolated: docker");
	assert.equal(new ContainerSandbox(config({ engine: "podman", outside: ["mcp_a", "mcp_b"] }), defaultExec).status(), "isolated: podman (outside: mcp_a, mcp_b)");
	assert.equal(new ContainerSandbox(config(), defaultExec).mode, "container");
});

const inspect = ["container", "inspect", "-f", "{{.State.Running}}", "pstack-0123456789ab-42"];

test("ensureStarted leaves a running container alone, replaces a stopped one, and starts a missing one", async () => {
	const scenario = async (state: Reply) => {
		const calls: Call[] = [];
		await new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? state : { code: 0, stdout: "id\n" }), calls)).ensureStarted();
		assert.ok(calls.every((c) => c.file === "/usr/bin/docker"));
		return calls.map((c) => c.args);
	};
	assert.deepEqual(await scenario({ code: 0, stdout: "true\n" }), [inspect]);
	assert.deepEqual(await scenario({ code: 0, stdout: "false\n" }), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config())]);
	assert.deepEqual(await scenario({ code: 1, stdout: "", stderr: "Error: No such container" }), [inspect, runArgs(config())]);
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
	assert.deepEqual(calls.slice(1).map((c) => c.args), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config())]);
});

test("runCommand and git check the container first, and a container that cannot start is a failure, not a throw", async () => {
	const calls: Call[] = [];
	const sandbox = new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? { code: 1, stdout: "" } : { code: 125, stdout: "", stderr: "Cannot connect to the Docker daemon\n" }), calls));
	const result = await sandbox.runCommand("npm test", "/work/trees/a", 1000);
	assert.equal(result.code, null);
	assert.equal(result.timedOut, false);
	assert.match(result.output, /Cannot connect to the Docker daemon/);
	const read = await sandbox.git(["status"], "/work/trees/a");
	assert.match(String(read.error?.message), /Cannot connect to the Docker daemon/);
	assert.ok(!calls.some((c) => c.args[0] === "exec"), "nothing is exec'd into a container that is not there");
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
			runs++;
			return runs === 1 ? { code: 125, stdout: "", stderr: "Unable to find image 'pstack-agent:abc'\n" } : { code: 0, stdout: "id\n" };
		}, []),
	);
	await assert.rejects(sandbox.ensureStarted(), /Unable to find image 'pstack-agent:abc'/);
	await sandbox.ensureStarted();
	assert.equal(runs, 2);
});

test("shutdown removes the container and ignores one that is already gone", async () => {
	const calls: Call[] = [];
	await new ContainerSandbox(config(), fakeRun(() => ({ code: 0, stdout: "" }), calls)).shutdown();
	assert.deepEqual(calls.map((c) => c.args), [["rm", "-f", "pstack-0123456789ab-42"]]);
	await new ContainerSandbox(config(), fakeRun(() => ({ code: 1, stdout: "", stderr: "Error: no such container pstack-0123456789ab-42\n" }), [])).shutdown();
	await assert.rejects(new ContainerSandbox(config(), fakeRun(() => ({ code: 125, stdout: "", stderr: "permission denied\n" }), [])).shutdown(), /permission denied/);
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
