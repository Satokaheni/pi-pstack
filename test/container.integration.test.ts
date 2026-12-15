// Runs against a real container engine, and only where one answers (a CI runner, a machine with Docker running). It
// builds the agent image, starts a container on a temp repo and checks the properties the unit tests can only fake.
// It starts no Pi. It removes only what it made itself: its temp repo's container and repo volume, found by that
// repo's hash. pstack-cache is shared with real sessions and stays.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type ContainerConfig, ContainerSandbox, execArgs, repoHash, sandboxEnv } from "../extensions/pstack/container.ts";
import { type Engine, defaultExec, engineAnswers } from "../extensions/pstack/engine.ts";
import { buildContext, ensureImage, piVersion } from "../extensions/pstack/image.ts";
import { canaryPathEnv, parseProbe, writeCanary } from "../extensions/pstack/probe.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROBE = "/opt/pstack/sandbox/probe.mjs";

const engines: Engine[] = ["docker", "podman"];
let engine: Engine | undefined;
let answer: Awaited<ReturnType<typeof engineAnswers>>;
for (const candidate of engines) {
	answer = await engineAnswers(candidate);
	if (answer) {
		engine = candidate;
		break;
	}
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
// The host may check files out with CRLF; what matters here is the content.
const text = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

test("a real container engine: image, probe, commands, branch export and in-place runs", { skip: engine ? false : "no container engine answered" }, async (t) => {
	assert.ok(engine && answer);
	const { path: enginePath } = answer;
	const root = mkdtempSync(join(tmpdir(), "pstack-it-"));
	const home = join(root, "home");
	const repo = join(root, "repo");
	mkdirSync(home, { recursive: true });
	mkdirSync(repo);
	const mainRoot = realpathSync(repo);
	const hash = repoHash(mainRoot);
	const volume = `pstack-repo-${hash}`;
	const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };

	// Only this repo's container and volume, by its hash. Safe to call twice; never touches pstack-cache.
	const cleanUp = async () => {
		const listed = await defaultExec(enginePath, ["ps", "-aq", "--filter", `name=pstack-${hash}-`], 30_000);
		for (const id of listed.stdout.split(/\s+/).filter(Boolean)) await defaultExec(enginePath, ["rm", "-f", id], 30_000);
		await defaultExec(enginePath, ["volume", "rm", "-f", volume], 30_000);
	};
	t.after(async () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await cleanUp();
		rmSync(root, { recursive: true, force: true });
	});

	// A host repo with a committed file, a dirty tracked file and an untracked one.
	git(mainRoot, "init", "-q", "-b", "main");
	// Off, so no detached git maintenance is still writing here when the test removes the folder.
	git(mainRoot, "config", "maintenance.auto", "false");
	writeFileSync(join(mainRoot, "a.txt"), "base\n");
	writeFileSync(join(mainRoot, "keep.txt"), "keep\n");
	git(mainRoot, "add", "-A");
	git(mainRoot, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
	writeFileSync(join(mainRoot, "a.txt"), "base\ndirty\n");
	writeFileSync(join(mainRoot, "u.txt"), "untracked\n");

	// The image, from a context with a dummy package list: a non-npm source, which the image leaves out, so nothing is installed.
	const settingsDir = join(home, ".pi", "agent");
	mkdirSync(settingsDir, { recursive: true });
	const context = buildContext(home, { piVersion: piVersion(), packages: ["git:example.invalid/not-installed"], pkgDir: REPO, settingsDir });
	assert.deepEqual(context.skipped, ["git:example.invalid/not-installed"]);
	await ensureImage(engine, enginePath, context, undefined);

	const name = `pstack-${hash}-${process.pid}-1-${Date.now().toString(16)}`;
	const pstackDir = join(home, ".pi", "agent", "pstack");
	const userAgents = join(pstackDir, "agents");
	mkdirSync(userAgents, { recursive: true });
	const config: ContainerConfig = {
		engine,
		enginePath,
		image: context.tag,
		name,
		repoHash: hash,
		mainRoot,
		outbox: join(pstackDir, "outbox", name),
		briefs: join(pstackDir, "briefs", name),
		readOnly: [{ host: userAgents, sandbox: "/roles/user" }],
		keys: {},
		outside: [],
	};
	const sandbox = new ContainerSandbox(config, defaultExec, Date.now, home);
	// Runs a command as an agent would and returns its output, which must have exited 0.
	const sh = async (command: string, dir = "/work"): Promise<string> => {
		const out = await sandbox.runCommand(command, dir, 120_000);
		assert.equal(out.code, 0, `${command}\n${out.output}`);
		return out.output;
	};

	await t.test("the probe finds nothing", async () => {
		await sandbox.ensureStarted();
		const env = sandboxEnv({ ...process.env, PSTACK_CANARY: writeCanary(home), PSTACK_CANARY_PATH: canaryPathEnv(home) }, config.keys);
		const out = await defaultExec(enginePath, execArgs(config, { dir: "/work", env, interactive: false }, ["node", PROBE]), 300_000, { env });
		assert.equal(out.code, 0, out.stderr);
		assert.deepEqual(parseProbe(out.stdout), []);
	});

	await t.test("a command runs", async () => {
		assert.equal((await sh("echo ok")).trim(), "ok");
	});

	await t.test("/work and /cache belong to uid 1000 and the agent can write them", async () => {
		const out = await sh("stat -c '%u:%g' /work /cache && touch /work/.w /cache/.w && rm /work/.w /cache/.w");
		assert.deepEqual(out.trim().split(/\s+/), ["1000:1000", "1000:1000"]);
	});

	await t.test("Pi's agent folder is writable and its links resolve", async () => {
		await sh("test -d /home/agent/pi-agent && test -w /home/agent/pi-agent");
		await sh("touch /home/agent/pi-agent/.w && rm /home/agent/pi-agent/.w");
		// -xtype l lists links whose target is missing.
		assert.equal((await sh("find /home/agent/pi-agent -maxdepth 1 -xtype l")).trim(), "");
	});

	await t.test("the image's Pi agent folder is readable by the agent and holds no auth.json", async () => {
		assert.equal((await sh("find /opt/pi-agent ! -type l ! -perm -o=r -print; find /opt/pi-agent -type d ! -perm -o=x -print")).trim(), "");
		await sh("test ! -e /opt/pi-agent/auth.json");
	});

	// No model is called: --version and list only start Pi and read its agent folder, as launchPi's runs do (run-agent.sh,
	// PI_CODING_AGENT_DIR=/home/agent/pi-agent, after agent-dir.sh made it).
	await t.test("Pi starts from the agent folder agent-dir.sh made, with pi-pstack configured", async () => {
		const version = await sandbox.exec(["pi", "--version"], "/work");
		assert.equal(version.code, 0, version.stderr);
		assert.ok(version.stdout.split(/\r?\n/).includes(piVersion()), version.stdout);
		const listed = await sandbox.exec(["pi", "list"], "/work");
		assert.equal(listed.code, 0, listed.stderr);
		assert.match(listed.stdout, /\/opt\/pstack/);
	});

	await t.test("/tmp is noexec, and fd and rg still run", async () => {
		await sh("grep -E ' /tmp [^ ]*noexec' /proc/self/mountinfo");
		const ran = await sandbox.runCommand("cp /bin/true /tmp/t && chmod +x /tmp/t && /tmp/t", "/work", 60_000);
		assert.notEqual(ran.code, 0, "a binary ran from /tmp");
		// Debian names fd fdfind, which is what Pi looks for on PATH.
		const found = await sh("fdfind --version && rg --version && fdfind . /src && rg --files /src", "/src");
		assert.match(found, /keep\.txt/);
	});

	await t.test("no host credential reaches the container's environment", async () => {
		process.env.GH_TOKEN = "ghp_fakefakefakefakefakefakefakefakefake";
		process.env.GITHUB_TOKEN = "ghp_fakefakefakefakefakefakefakefakefake";
		const env = await sh("printenv");
		assert.ok(!env.includes("GH_TOKEN"), "GH_TOKEN");
		assert.ok(!env.includes("GITHUB_TOKEN"), "GITHUB_TOKEN");
		assert.ok(!env.includes("ghp_fake"), "the token value");
		assert.match(env, /^PSTACK_IN_SANDBOX=1$/m);
	});

	await t.test("a story branch is committed in a worktree and exported to the host repo", async () => {
		const tree = await sandbox.createWorktree(mainRoot, "story", "1");
		await sh("printf 'hello\\n' > story.txt && git add story.txt && git -c user.name=pstack -c user.email=pstack@localhost -c commit.gpgsign=false commit -q -m story", tree.dir);
		await sandbox.exportBranch(mainRoot, tree);
		assert.equal(git(mainRoot, "rev-parse", "--verify", `refs/heads/${tree.branch}`).trim().length, 40);
		assert.equal(git(mainRoot, "show", `${tree.branch}:story.txt`).replace(/\r\n/g, "\n"), "hello\n");
	});

	await t.test("an in-place run's edits come back to the checkout, and a second finish brings only the new ones", async () => {
		const dir = await sandbox.startInPlace(mainRoot, mainRoot, "run-1");
		assert.equal(dir, "/work/runs/run-1");
		// The run starts from the checkout as it is: the dirty tracked file and the untracked one are there.
		assert.equal(await sh("cat a.txt u.txt", dir), "base\ndirty\nuntracked\n");

		await sh("printf 'one\\n' > a.txt && printf 'n1\\n' > new1.txt", dir);
		const first = await sandbox.finishInPlace(mainRoot, "run-1");
		assert.match(first[0], /^Applied run run-1's changes to .* \(2 files\)/);
		assert.equal(text(join(mainRoot, "a.txt")), "one\n");
		assert.equal(text(join(mainRoot, "new1.txt")), "n1\n");

		await sh("printf 'n2\\n' > new2.txt", dir);
		const second = await sandbox.finishInPlace(mainRoot, "run-1");
		// One file: the first edit is not applied again.
		assert.match(second[0], /^Applied run run-1's changes to .* \(1 file\)/);
		assert.equal(text(join(mainRoot, "new2.txt")), "n2\n");
		assert.equal(text(join(mainRoot, "a.txt")), "one\n");
		assert.equal(text(join(mainRoot, "new1.txt")), "n1\n");
	});

	await t.test("a result that writes a hook is refused and nothing is applied", async () => {
		const dir = await sandbox.startInPlace(mainRoot, mainRoot, "run-2");
		assert.equal(dir, "/work/runs/run-2");
		await sh("mkdir -p .husky && printf 'echo hi\\n' > .husky/pre-commit && printf 'x\\n' > fine.txt", dir);
		const lines = await sandbox.finishInPlace(mainRoot, "run-2");
		assert.match(lines[0], /were not applied/);
		assert.match(lines[0], /\.husky\/pre-commit/);
		assert.ok(!existsSync(join(mainRoot, ".husky")));
		assert.ok(!existsSync(join(mainRoot, "fine.txt")), "nothing from the refused result landed");
	});

	await t.test("shutdown removes the container, and the test removes its own volume", async () => {
		await sandbox.shutdown();
		const gone = await defaultExec(enginePath, ["container", "inspect", name], 30_000);
		assert.notEqual(gone.code, 0, "the container is gone");
		await cleanUp();
		assert.notEqual((await defaultExec(enginePath, ["volume", "inspect", volume], 30_000)).code, 0, "the volume is gone");
	});
});
