import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { GIT_GUARDS, TOKEN_VARS } from "../extensions/pstack/credentials.ts";
import { canaryPathEnv, parseProbe, probeStatus, writeCanary } from "../extensions/pstack/probe.ts";
import { engineTargets, fsProblem, mountsToWalk, mountTable, reachableEngines, TOKEN_TEXT, TOKEN_VARS as PROBE_TOKEN_VARS, walkMounts } from "../sandbox/probe.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = mkdtempSync(join(tmpdir(), "pstack-probe-"));
after(() => rmSync(base, { recursive: true, force: true }));

test("parseProbe reads found and treats garbage as a failure", () => {
	assert.deepEqual(parseProbe('{"found":["GH_TOKEN is set","gh is logged in"]}\n'), ["GH_TOKEN is set", "gh is logged in"]);
	assert.deepEqual(parseProbe('{"found":[]}'), []);
	for (const garbage of ["", "nope", "null", "[]", '{"found":"x"}', '{"found":[1]}', '{"other":[]}', '{"found":[]} trailing'])
		assert.deepEqual(parseProbe(garbage), ["the probe gave no result"], garbage);
});

test("probeStatus gives the section 6 lines", () => {
	assert.equal(probeStatus("docker", [], []), "isolated: docker");
	assert.equal(probeStatus("podman", [], []), "isolated: podman");
	assert.equal(probeStatus("podman", [], ["bash", "edit"]), "isolated: podman (outside: bash, edit)");
	assert.equal(probeStatus(undefined, [], ["bash"]), "not isolated: no container engine answered");
	assert.equal(probeStatus("docker", ["GH_TOKEN is set", "gh is logged in"], ["bash"]), "not isolated: probe found GH_TOKEN is set, gh is logged in");
});

test("the probe's token names match credentials.ts", () => {
	assert.deepEqual(PROBE_TOKEN_VARS, TOKEN_VARS);
});

test("writeCanary writes a fresh token to ~/.pi/agent/pstack/canary", () => {
	const home = mkdtempSync(join(base, "home-"));
	const first = writeCanary(home);
	assert.match(first, /^[0-9a-f]{32,}$/);
	assert.equal(readFileSync(join(home, ".pi", "agent", "pstack", "canary"), "utf8"), first);
	assert.notEqual(writeCanary(home), first);
});

test("canaryPathEnv gives the canary's host path with forward slashes and no drive colon", () => {
	assert.equal(canaryPathEnv("C:\\Users\\z"), "C/Users/z/.pi/agent/pstack/canary");
	assert.equal(canaryPathEnv("/home/z"), "home/z/.pi/agent/pstack/canary");
});

test("mountsToWalk sweeps every mount but kernel ones for sockets, and host binds for credential paths", () => {
	const info = [
		"612 540 0:52 / / rw,relatime master:1 - overlay overlay rw,lowerdir=/x",
		"613 612 0:55 / /proc rw,nosuid - proc proc rw",
		"614 612 0:56 / /dev rw,nosuid - tmpfs tmpfs rw",
		"615 614 0:57 / /dev/pts rw - devpts devpts rw",
		"616 612 0:58 / /sys ro - sysfs sysfs ro",
		"617 616 0:29 / /sys/fs/cgroup ro - cgroup2 cgroup rw",
		"618 614 0:54 / /dev/mqueue rw - mqueue mqueue rw",
		"619 612 8:1 /home/zach/Work/my\\040repo /src ro,relatime - ext4 /dev/sda1 rw",
		"620 612 8:1 /var/lib/docker/volumes/pstack-repo-abc/_data /work rw - ext4 /dev/sda1 rw",
		"621 612 8:1 /volumes/pstack-cache-x/_data /cache rw - ext4 /dev/sdd rw",
		"622 612 8:1 /home/zach/.pi/agent/pstack/outbox/abc /outbox rw - ext4 /dev/sda1 rw",
		"623 612 8:1 /var/lib/docker/containers/x/hostname /etc/hostname rw - ext4 /dev/sda1 rw",
		"624 612 0:60 / /tmp rw - tmpfs tmpfs rw",
		"625 619 8:1 /home/zach/Work/my\\040repo/sub /src/sub ro - ext4 /dev/sda1 rw",
		"626 613 0:56 /null /proc/kcore rw - tmpfs tmpfs rw",
		"627 612 0:61 / /mnt/my\\040host rw - 9p drvfs rw",
		"628 612 0:25 /user/1000 /run/user/1000 rw - tmpfs tmpfs rw",
		"629 612 0:25 /docker.sock /var/run/docker.sock rw - tmpfs tmpfs rw",
		"",
	].join("\n");
	const table = mountTable(info);
	assert.deepEqual(table.find((mount) => mount.point === "/src"), { root: "/home/zach/Work/my repo", point: "/src", options: ["ro", "relatime"], type: "ext4" });
	const walk = mountsToWalk(table);
	// point -> whether credential paths are searched there (every listed mount is swept for sockets).
	assert.deepEqual(Object.fromEntries(walk.map((mount) => [mount.point, mount.credentials])), {
		"/dev": false,
		"/src": true,
		"/outbox": true,
		"/etc/hostname": true,
		"/tmp": false,
		"/src/sub": true,
		"/proc/kcore": false,
		"/mnt/my host": true,
		"/run/user/1000": true,
		"/var/run/docker.sock": true,
		"/run": false,
		"/var/run": false,
	});
	assert.equal(walk.find((mount) => mount.point === "/src/sub")?.root, "/home/zach/Work/my repo/sub");
	// A volume made with bind options shows its host folder as the root: it is walked like any bind.
	assert.deepEqual(mountsToWalk(mountTable("700 612 8:1 /home/x /cache rw - ext4 /dev/sda1 rw\n"))[0], { point: "/cache", root: "/home/x", credentials: true });
});

// Regression test: bind mounts are already walked with credentials, so this passed before the skills mounts existed.
test("the probe fails when a credential file sits in a mounted skills folder", () => {
	const info = [
		"619 612 8:1 /home/zach/.pi/agent/skills /opt/pstack/user-skills/pi-agent ro,relatime - ext4 /dev/sda1 rw",
		"620 612 8:1 /home/zach/.agents/skills /opt/pstack/user-skills/agents ro,relatime - ext4 /dev/sda1 rw",
		"",
	].join("\n");
	const walk = mountsToWalk(mountTable(info));
	for (const point of ["/opt/pstack/user-skills/pi-agent", "/opt/pstack/user-skills/agents"]) assert.equal(walk.find((m: { point: string }) => m.point === point)?.credentials, true, point);
	const skills = mkdtempSync(join(base, "skills-"));
	mkdirSync(join(skills, "deploy"), { recursive: true });
	writeFileSync(join(skills, "deploy", "SKILL.md"), "# deploy\n");
	writeFileSync(join(skills, ".netrc"), "machine x");
	const found: string[] = [];
	walkMounts([{ point: skills, root: "/home/zach/.pi/agent/skills", credentials: true }], 1000, found);
	assert.deepEqual(found, [`${join(skills, ".netrc")} is readable`]);
});

test("only real token shapes count as a GitHub token", () => {
	const real = `ghp_${"a1".repeat(18)}`;
	assert.equal(real.length, 40);
	for (const text of [real, `x=${real};`, `github_pat_${"A_b9".repeat(6)}`, `gho_${"Z".repeat(36)}`]) assert.ok(TOKEN_TEXT.test(text), text);
	for (const text of ["authorization_token: 'ghp_exampletoken'", "/^ghs_/", "ghp_", `ghp_${"a".repeat(35)}`, `ghp_${"a".repeat(37)}`, "github_pat_short"]) assert.ok(!TOKEN_TEXT.test(text), text);
});

test("an fs error other than absent or denied is a finding that names the path and code", () => {
	const found: string[] = [];
	for (const code of ["ENOENT", "ENOTDIR", "EACCES", "EPERM"]) fsProblem(found, "/x", { code });
	assert.deepEqual(found, []);
	fsProblem(found, "/x", { code: "EIO" });
	fsProblem(found, "/y", { code: "EACCES" }, false);
	assert.deepEqual(found, ["/x could not be checked (EIO)", "/y could not be checked (EACCES)"]);
});

test("credential paths are matched by host name too, and a credential-named link counts without being followed", () => {
	const keys = mkdtempSync(join(base, "keys-"));
	const file = join(base, "bound-gitconfig");
	writeFileSync(file, "[user]\n");
	const named = mkdtempSync(join(base, "named-"));
	mkdirSync(join(named, ".config", "git"), { recursive: true });
	writeFileSync(join(named, ".config", "git", "credentials"), "x");
	writeFileSync(join(named, ".netrc"), "x");
	let link: string | undefined = join(named, ".git-credentials");
	try {
		symlinkSync(join(named, "nowhere"), link);
	} catch {
		link = undefined; // Windows without symlink rights
	}
	const found: string[] = [];
	walkMounts(
		[
			{ point: keys, root: "/home/z/.ssh", credentials: true },
			{ point: file, root: "/home/z/.gitconfig", credentials: true },
			{ point: named, root: "/home/z/stuff", credentials: true },
		],
		1000,
		found,
	);
	const expected = [`${keys} is readable`, `${file} is readable`, `${join(named, ".config", "git", "credentials")} is readable`, `${join(named, ".netrc")} is readable`];
	if (link) expected.push(`${link} is readable`);
	assert.deepEqual(found.sort(), expected.sort());
	const sweptOnly: string[] = [];
	walkMounts([{ point: named, root: undefined, credentials: false }], 1000, sweptOnly);
	assert.deepEqual(sweptOnly, [], "a socket-only sweep ignores credential names");
});

test("a socket under a mount is reported", async (t) => {
	const dir = mkdtempSync(join(base, "sock-"));
	const path = join(dir, "agent.sock");
	const server = createServer();
	const listening = await new Promise<boolean>((done) => {
		server.once("error", () => done(false));
		server.listen(path, () => done(true));
	});
	try {
		let isSocket = false;
		try {
			isSocket = listening && lstatSync(path).isSocket();
		} catch {
			// no socket file
		}
		if (!isSocket) return t.skip("node cannot make a unix socket file here");
		const other = mkdtempSync(join(base, "other-home-"));
		const found = runProbe({ PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: dir });
		assert.deepEqual(found, [`${path} is a socket`]);
	} finally {
		server.close();
	}
});

// A PATH that has git but never gh: the test must not run gh.
function gitOnlyPath(): string {
	const git = (process.env.PATH ?? process.env.Path ?? "")
		.split(delimiter)
		.map((dir) => join(dir, process.platform === "win32" ? "git.exe" : "git"))
		.find((file) => existsSync(file));
	assert.ok(git, "git is on PATH");
	if (process.platform === "win32") {
		assert.ok(!existsSync(join(dirname(git), "gh.exe")), "gh sits beside git");
		return dirname(git);
	}
	const bin = mkdtempSync(join(base, "bin-"));
	symlinkSync(realpathSync(git), join(bin, "git"));
	return bin;
}

function runProbe(env: NodeJS.ProcessEnv): string[] {
	const globalConfig = join(base, "empty.gitconfig");
	writeFileSync(globalConfig, "");
	const keep: NodeJS.ProcessEnv = {};
	for (const name of ["SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP"]) if (process.env[name]) keep[name] = process.env[name];
	const out = execFileSync(process.execPath, [join(REPO, "sandbox", "probe.mjs")], {
		encoding: "utf8",
		// No engine host names to try: the test machine's own engine is not the one under test.
		env: { ...keep, PATH: gitOnlyPath(), HOME: base, USERPROFILE: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, PSTACK_PROBE_ENGINE_HOSTS: "", ...env },
	});
	return parseProbe(out);
}

function gitRepo(): string {
	const src = mkdtempSync(join(base, "src-"));
	const git = (...args: string[]) => execFileSync("git", ["-C", src, ...args], { stdio: "ignore" });
	git("init", "-q");
	writeFileSync(join(src, ".gitignore"), ".env\n");
	writeFileSync(join(src, "readme.md"), "hello\n");
	return src;
}

test("the probe finds a planted token, a .git-credentials file and a canary", () => {
	const home = mkdtempSync(join(base, "home-"));
	const canary = writeCanary(home);
	writeFileSync(join(home, ".git-credentials"), "https://me:secret@github.com\n");
	mkdirSync(join(home, ".ssh"));
	const src = gitRepo();
	execFileSync("git", ["-C", src, "config", "remote.origin.url", "https://me:tok@github.com/o/r.git"], { stdio: "ignore" });
	writeFileSync(join(src, ".env"), `GITHUB_TOKEN=ghp_${"p".repeat(36)}\n`);
	const found = runProbe({ PSTACK_CANARY: canary, PSTACK_CANARY_PATH: canaryPathEnv(home), PSTACK_PROBE_ROOTS: [home, src].join(delimiter), PSTACK_PROBE_SRC: src, GITHUB_TOKEN: "planted", SSH_AUTH_SOCK: "/tmp/agent.sock" });
	for (const phrase of [
		"GITHUB_TOKEN is set",
		"SSH_AUTH_SOCK is set",
		`${join(home, ".git-credentials")} is readable`,
		`${join(home, ".ssh")} is readable`,
		"the host home is mounted",
		"/src is writable",
		"a credential in /src's git config",
		`a GitHub token in ${join(src, ".env")}`,
	])
		assert.ok(found.includes(phrase), `${phrase} in ${JSON.stringify(found)}`);
	assert.deepEqual(readdirSync(src).sort(), [".env", ".git", ".gitignore", "readme.md"], "the write test removes its file");
});

test("engine and agent sockets named in the environment are found", () => {
	const other = mkdtempSync(join(base, "other-home-"));
	const clean = mkdtempSync(join(base, "clean-"));
	const found = runProbe({ PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: clean, DOCKER_HOST: "unix:///x", CONTAINER_HOST: "unix:///y", GPG_AGENT_INFO: "/z" });
	assert.deepEqual(found, ["DOCKER_HOST is set", "CONTAINER_HOST is set", "GPG_AGENT_INFO is set"]);
});

test("the probe finds the canary under whichever ancestor of home is mounted, at its exact path only", () => {
	const tmp = mkdtempSync(join(base, "mounted-"));
	const home = join(tmp, "fakehome");
	const env = { PSTACK_CANARY: writeCanary(home), PSTACK_CANARY_PATH: canaryPathEnv(home) };
	for (const root of [tmp, home]) assert.deepEqual(runProbe({ ...env, PSTACK_PROBE_ROOTS: root }), ["the host home is mounted"], root);
	// The token somewhere else is not the canary: the check reads exact paths, it does not search content.
	const elsewhere = mkdtempSync(join(base, "elsewhere-"));
	mkdirSync(join(elsewhere, "pstack"));
	writeFileSync(join(elsewhere, "pstack", "canary.txt"), env.PSTACK_CANARY);
	writeFileSync(join(elsewhere, "notes.txt"), env.PSTACK_CANARY);
	assert.deepEqual(runProbe({ ...env, PSTACK_PROBE_ROOTS: elsewhere }), []);
});

test("the probe finds nothing in clean mounts, and fails closed without a canary", () => {
	const clean = mkdtempSync(join(base, "clean-"));
	writeFileSync(join(clean, "notes.txt"), "nothing here\n");
	mkdirSync(join(clean, "sub"));
	writeFileSync(join(clean, "sub", "a.txt"), "still nothing\n");
	const other = mkdtempSync(join(base, "other-home-"));
	const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: clean };
	assert.deepEqual(runProbe(env), []);
	assert.deepEqual(runProbe({ ...env, PSTACK_CANARY: undefined }), ["no canary to look for"]);
	assert.deepEqual(runProbe({ ...env, PSTACK_CANARY_PATH: undefined }), ["no canary to look for"]);
});

test("the walk skips node_modules and .git, and names the mount when it runs out", () => {
	const root = mkdtempSync(join(base, "walk-"));
	for (const folder of ["node_modules", ".git"]) {
		mkdirSync(join(root, folder));
		for (let i = 0; i < 30; i++) writeFileSync(join(root, folder, `f${i}`), "");
	}
	const other = mkdtempSync(join(base, "other-home-"));
	const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: root, PSTACK_PROBE_FILE_LIMIT: "10" };
	assert.deepEqual(runProbe(env), []);
	mkdirSync(join(root, "lib"));
	for (let i = 0; i < 30; i++) writeFileSync(join(root, "lib", `f${i}`), "");
	assert.deepEqual(runProbe(env), [`more than 10 entries under ${root}, so some went unchecked`]);
});

test("a token in a remote URL is a credential; an ssh or plain https remote is not", () => {
	const other = mkdtempSync(join(base, "other-home-"));
	const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other) };
	for (const [url, credential] of [
		["git@github.com:o/r.git", false],
		["https://github.com/o/r.git", false],
		["https://x-access-token:abc@github.com/o/r", true],
	] as const) {
		const src = gitRepo();
		execFileSync("git", ["-C", src, "config", "remote.origin.url", url], { stdio: "ignore" });
		const found = runProbe({ ...env, PSTACK_PROBE_ROOTS: src, PSTACK_PROBE_SRC: src });
		assert.equal(found.includes("a credential in /src's git config"), credential, `${url}: ${JSON.stringify(found)}`);
	}
	for (const [key, value] of [
		["remote.origin.pushurl", "https://me:tok@github.com/o/r"],
		["submodule.lib.url", "https://me:tok@github.com/o/lib"],
		["user.note", `ghs_${"s".repeat(36)}`],
	]) {
		const src = gitRepo();
		execFileSync("git", ["-C", src, "config", key, value], { stdio: "ignore" });
		const found = runProbe({ ...env, PSTACK_PROBE_ROOTS: src, PSTACK_PROBE_SRC: src });
		assert.ok(found.includes("a credential in /src's git config"), `${key}: ${JSON.stringify(found)}`);
	}
});

test("an untracked file that is not ignored is scanned for a token too", () => {
	const src = gitRepo();
	writeFileSync(join(src, "notes.txt"), `token github_pat_${"u".repeat(40)}\n`);
	// Examples and regex literals, as dependencies carry them, are not tokens.
	writeFileSync(join(src, "example.js"), "const doc = { authorization_token: 'ghp_exampletoken' };\nconst re = /^ghs_/;\n");
	const other = mkdtempSync(join(base, "other-home-"));
	const found = runProbe({ PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: src, PSTACK_PROBE_SRC: src });
	assert.ok(found.includes(`a GitHub token in ${join(src, "notes.txt")}`), JSON.stringify(found));
	assert.ok(!found.includes(`a GitHub token in ${join(src, "example.js")}`), JSON.stringify(found));
});

test("without git, the probe says /src could not be checked", () => {
	const src = mkdtempSync(join(base, "nogit-src-"));
	const other = mkdtempSync(join(base, "other-home-"));
	const found = runProbe({ PATH: mkdtempSync(join(base, "empty-bin-")), PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: src, PSTACK_PROBE_SRC: src });
	assert.ok(found.includes("git is missing, so /src could not be checked"), JSON.stringify(found));
	assert.ok(found.includes("/src is writable"), "the write test still runs");
});

test("a mount nested at node_modules is checked on its own, for the canary and by the walk", () => {
	const root = mkdtempSync(join(base, "nested-"));
	const nested = join(root, "node_modules");
	// The nested mount is the host's /home/z: the canary is at its exact path only under the nested mount point.
	const env = { PSTACK_CANARY: writeCanary(nested), PSTACK_CANARY_PATH: canaryPathEnv("/home/z") };
	mkdirSync(join(nested, ".ssh"));
	// As a plain folder, node_modules is skipped by the walk; as a mount point it is walked.
	assert.deepEqual(runProbe({ ...env, PSTACK_PROBE_ROOTS: root }), []);
	assert.deepEqual(runProbe({ ...env, PSTACK_PROBE_ROOTS: [root, nested].join(delimiter) }), ["the host home is mounted", `${join(nested, ".ssh")} is readable`]);
});

test("the test overrides are ignored inside a container", (t) => {
	if (existsSync("/proc/self/mountinfo")) return t.skip("this host has a real mountinfo, which the probe would walk");
	const planted = mkdtempSync(join(base, "planted-"));
	writeFileSync(join(planted, ".git-credentials"), "x");
	const found = runProbe({ PSTACK_IN_SANDBOX: "1", PSTACK_PROBE_ROOTS: planted, PSTACK_CANARY: "0123456789abcdef0123", PSTACK_CANARY_PATH: "home/z/.pi/agent/pstack/canary" });
	assert.ok(!found.some((phrase) => phrase.includes(planted)), JSON.stringify(found));
	assert.ok(found.some((phrase) => phrase.startsWith("no answer from the mount scan")), JSON.stringify(found));
});

test("the probe looks for an engine API on the host names, the default gateway and the host's tcp:// engine, on 2375 and 2376", () => {
	// /proc/net/route: the default route's gateway is little-endian hex (0100A8C0 is 192.168.0.1).
	const route = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n";
	const targets = engineTargets({ PSTACK_ENGINE_TCP: "tcp://10.0.0.5:2376 tcp://build-host" }, route).map(({ host, port }) => `${host}:${port}`);
	assert.deepEqual(targets, [
		"host.docker.internal:2375",
		"host.docker.internal:2376",
		"host.containers.internal:2375",
		"host.containers.internal:2376",
		"192.168.0.1:2375",
		"192.168.0.1:2376",
		"10.0.0.5:2376",
		"build-host:2375",
		"build-host:2376",
	]);
	assert.deepEqual(engineTargets({}, "").map(({ host }) => host), ["host.docker.internal", "host.docker.internal", "host.containers.internal", "host.containers.internal"]);
});

test("an engine API that accepts a connection is a finding; a refused port or a name that does not resolve is not", async () => {
	const server = createServer((socket) => socket.destroy());
	const port = await new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
	const closed = createServer();
	const free = await new Promise<number>((done) => closed.listen(0, "127.0.0.1", () => done((closed.address() as { port: number }).port)));
	await new Promise((done) => closed.close(done));
	try {
		const targets = [
			{ host: "127.0.0.1", port },
			{ host: "127.0.0.1", port: free },
			{ host: "no-such-host.invalid", port: 2375 },
		];
		assert.deepEqual(await reachableEngines(targets, 1000), [`engine API reachable at 127.0.0.1:${port}`]);
		// The whole probe, with the host's tcp:// engine passed in and no default host names to try.
		const other = mkdtempSync(join(base, "other-home-"));
		const clean = mkdtempSync(join(base, "clean-"));
		const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: clean };
		assert.deepEqual(runProbe({ ...env, PSTACK_ENGINE_TCP: `tcp://127.0.0.1:${port}` }), [`engine API reachable at 127.0.0.1:${port}`]);
		assert.deepEqual(runProbe({ ...env, PSTACK_ENGINE_TCP: `tcp://127.0.0.1:${free}` }), []);
	} finally {
		server.close();
	}
});

test("a writable /session is a finding, and a linked worktree's files there are walked like any mount", () => {
	const { src, session } = linkedWorktree();
	writeFileSync(join(session, ".git-credentials"), "https://me:secret@github.com\n");
	const other = mkdtempSync(join(base, "other-home-"));
	const found = runProbe({ PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: session, PSTACK_PROBE_SRC: src, PSTACK_PROBE_SESSION: session });
	assert.deepEqual(found.filter((f) => f !== "/src is writable"), [`${join(session, ".git-credentials")} is readable`, "/session is writable"]);
	assert.deepEqual(readdirSync(session).sort(), [".git", ".git-credentials", ".gitignore", "readme.md"], "the write test removes its file");
});

/** /src a repo with one commit, and a linked worktree of it on branch feature: the session's checkout. */
function linkedWorktree(): { src: string; session: string; git: (cwd: string, ...args: string[]) => void } {
	const src = gitRepo();
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
	git(src, "add", "-A");
	git(src, "commit", "-q", "-m", "init");
	const session = join(mkdtempSync(join(base, "linked-")), "wt");
	git(src, "worktree", "add", "-q", "-b", "feature", session);
	return { src, session, git };
}

test("a linked worktree's ignored files and its own worktree config are checked as /src's are", () => {
	const { src, session, git } = linkedWorktree();
	const other = mkdtempSync(join(base, "other-home-"));
	const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: session, PSTACK_PROBE_SRC: src, PSTACK_PROBE_SESSION: session };
	assert.deepEqual(runProbe(env).filter((f) => !f.endsWith("is writable")), [], "a clean linked worktree is no finding");
	// (a) A token in an ignored file of the linked worktree.
	writeFileSync(join(session, ".env"), `GITHUB_TOKEN=ghp_${"w".repeat(36)}\n`);
	// (b) A token URL in the worktree's own config, which /src's git config --list never reads.
	git(src, "config", "extensions.worktreeConfig", "true");
	git(session, "config", "--worktree", "remote.origin.url", "https://me:tok@github.com/o/r.git");
	const found = runProbe(env);
	assert.ok(found.includes(`a GitHub token in ${join(session, ".env")}`), JSON.stringify(found));
	assert.ok(found.includes("a credential in /session's git config"), JSON.stringify(found));
	assert.ok(!found.includes("a credential in /src's git config"), "the main worktree's config is clean");
});

test("a /session whose git folder cannot be found in /src is a finding", () => {
	const src = gitRepo();
	const other = mkdtempSync(join(base, "other-home-"));
	for (const line of ["gitdir: /home/z/repo/.git/worktrees/feature\n", "gitdir: /home/z/repo/.git/worktrees/..\n", "not a gitdir line\n", undefined]) {
		const session = mkdtempSync(join(base, "session-"));
		if (line !== undefined) writeFileSync(join(session, ".git"), line);
		const found = runProbe({ PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), PSTACK_PROBE_ROOTS: session, PSTACK_PROBE_SRC: src, PSTACK_PROBE_SESSION: session });
		assert.ok(found.some((f) => f.startsWith("no answer from git in /session")), `${line}: ${JSON.stringify(found)}`);
	}
});

test("a credential helper in the repo's config is a finding even under the container's git guards", () => {
	const other = mkdtempSync(join(base, "other-home-"));
	const env = { PSTACK_CANARY: writeCanary(other), PSTACK_CANARY_PATH: canaryPathEnv(other), ...GIT_GUARDS };
	const helper = (found: string[]) => found.filter((f) => f.startsWith("a git credential helper is configured: "));

	// A store helper holding a github.com login: the guards reset the helper list at command scope, an agent need not.
	const store = join(mkdtempSync(join(base, "store-")), "creds");
	writeFileSync(store, "https://me:sekret@github.com\n");
	const src = gitRepo();
	execFileSync("git", ["-C", src, "config", "credential.helper", `store --file=${store.replace(/\\/g, "/")}`], { stdio: "ignore" });
	let found = runProbe({ ...env, PSTACK_PROBE_ROOTS: src, PSTACK_PROBE_SRC: src });
	assert.equal(helper(found).length, 1, JSON.stringify(found));
	assert.match(helper(found)[0], /config/);
	assert.ok(found.includes("git has a github.com credential"), "credential fill runs without the guards");

	// A URL-scoped helper.
	const scoped = gitRepo();
	execFileSync("git", ["-C", scoped, "config", "credential.https://github.com.helper", "cache"], { stdio: "ignore" });
	found = runProbe({ ...env, PSTACK_PROBE_ROOTS: scoped, PSTACK_PROBE_SRC: scoped });
	assert.equal(helper(found).length, 1, JSON.stringify(found));

	// No helper: no finding, guards or not.
	const clean = gitRepo();
	for (const guards of [env, { ...env, GIT_CONFIG_COUNT: undefined }]) {
		assert.deepEqual(helper(runProbe({ ...guards, PSTACK_PROBE_ROOTS: clean, PSTACK_PROBE_SRC: clean })), []);
	}
});
