import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TOKEN_VARS } from "../extensions/pstack/credentials.ts";
import { canaryPathEnv, parseProbe, probeStatus, writeCanary } from "../extensions/pstack/probe.ts";
import { mountRoots, TOKEN_VARS as PROBE_TOKEN_VARS } from "../sandbox/probe.mjs";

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

test("mountRoots keeps bind mounts and drops the overlay root, pseudo filesystems and engine volumes", () => {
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
		"621 612 8:1 /docker/volumes/pstack-cache/_data /cache rw - ext4 /dev/sdd rw",
		"622 612 8:1 /home/zach/.pi/agent/pstack/outbox/abc /outbox rw - ext4 /dev/sda1 rw",
		"623 612 8:1 /var/lib/docker/containers/x/hostname /etc/hostname rw - ext4 /dev/sda1 rw",
		"624 612 0:60 / /tmp rw - tmpfs tmpfs rw",
		"625 619 8:1 /home/zach/Work/my\\040repo/sub /src/sub ro - ext4 /dev/sda1 rw",
		"626 613 0:56 /null /proc/kcore rw - tmpfs tmpfs rw",
		"627 612 0:61 / /mnt/my\\040host rw - 9p drvfs rw",
		"",
	].join("\n");
	assert.deepEqual(mountRoots(info), ["/etc/hostname", "/mnt/my host", "/outbox", "/src"]);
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
		env: { ...keep, PATH: gitOnlyPath(), HOME: base, USERPROFILE: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, ...env },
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
	writeFileSync(join(src, ".env"), "GITHUB_TOKEN=ghp_plantedplantedplanted\n");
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
});
