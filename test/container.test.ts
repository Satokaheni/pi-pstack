import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type ContainerConfig, ContainerSandbox, execArgs, repoHash, runArgs, sandboxEnv } from "../extensions/pstack/container.ts";
import { type ExecLike, defaultExec } from "../extensions/pstack/engine.ts";
import { type SpawnOptions, SubagentManager, sandboxFor } from "../extensions/pstack/runner.ts";
import type { PiLaunch, Sandbox } from "../extensions/pstack/sandbox.ts";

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
	assert.ok(mounts.includes(`type=bind,src=${config().briefs},dst=/briefs,readonly`), "the container cannot write the folder the host writes briefs into");
	assert.ok(mounts.includes(`type=bind,src=${config().readOnly[0].host},dst=/roles/user,readonly`));
	assert.deepEqual(valuesOf(args, "-e"), ["HOME=/home/agent", "npm_config_cache=/cache/npm", "PSTACK_IN_SANDBOX=1", "PI_CODING_AGENT_DIR=/home/agent/pi-agent"]);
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

test("status names the engine, and the tools that run outside", () => {
	assert.equal(new ContainerSandbox(config(), defaultExec).status(), "isolated: docker");
	assert.equal(new ContainerSandbox(config({ engine: "podman", outside: ["mcp_a", "mcp_b"] }), defaultExec).status(), "isolated: podman (outside: mcp_a, mcp_b)");
	assert.equal(new ContainerSandbox(config(), defaultExec).mode, "container");
});

const inspect = ["container", "inspect", "-f", "{{.State.Running}}", "pstack-0123456789ab-42"];
const setup = ["exec", "pstack-0123456789ab-42", "/opt/pstack/sandbox/agent-dir.sh"];

test("ensureStarted leaves a running container alone, replaces a stopped one, and starts a missing one", async () => {
	const scenario = async (state: Reply) => {
		const calls: Call[] = [];
		await new ContainerSandbox(config(), fakeRun((call) => (call.args[1] === "inspect" ? state : { code: 0, stdout: "id\n" }), calls)).ensureStarted();
		assert.ok(calls.every((c) => c.file === "/usr/bin/docker"));
		return calls.map((c) => c.args);
	};
	assert.deepEqual(await scenario({ code: 0, stdout: "true\n" }), [inspect]);
	assert.deepEqual(await scenario({ code: 0, stdout: "false\n" }), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config()), setup]);
	assert.deepEqual(await scenario({ code: 1, stdout: "", stderr: "Error: No such container" }), [inspect, runArgs(config()), setup]);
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
	assert.deepEqual(calls.slice(1).map((c) => c.args), [inspect, ["rm", "-f", "pstack-0123456789ab-42"], runArgs(config()), setup]);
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
		const refused = (provider: string) => ({ message: `${provider} has no API key in ~/.pi/agent/auth.json (an OAuth login cannot be passed into the container)` });
		// An OAuth login only: auth.json gave no key.
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("anthropic/claude-haiku-4-5")), refused("anthropic"));
		// No model: Pi's defaultProvider.
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs()), refused("openai"));
		await assert.rejects(sandbox.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("claude-haiku-4-5")), refused("openai"));
		// A provider pstack has no key name for.
		const keyed = new ContainerSandbox(config({ briefs: s.briefs }), running(() => ({ code: 0, stdout: "" }), calls), Date.now, s.home);
		await assert.rejects(keyed.launchPi("a1", { "task.md": "t" }, "/work", {}, piArgs("google/gemini-2.5-pro")), refused("google"));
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

test("inside the sandbox, subagents launch natively", () => {
	const container = new ContainerSandbox(config(), defaultExec);
	const options = { label: "l", agent: "general", prompt: "", cwd: ".", readonly: true, background: false, depth: 1, sandbox: container };
	assert.equal(sandboxFor(options, { PSTACK_IN_SANDBOX: "1" }).mode, "plain");
	assert.equal(sandboxFor(options, {}), container);
	assert.equal(sandboxFor({ ...options, sandbox: undefined }, {}).mode, "plain");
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
	const message = "anthropic has no API key in ~/.pi/agent/auth.json (an OAuth login cannot be passed into the container)";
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
