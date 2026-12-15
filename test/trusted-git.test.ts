// The extension's own git and gh calls hold the user's credentials, so they must run nothing an agent can write:
// no hooks, no fsmonitor, no repo-level credential helper, ssh command, URL rewrite or refspec, no local "remote".
// Everything here is local: no call reaches a network remote.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pstack-trusted-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// A temp folder of its own: test files run in parallel, and another file's hooks folders would change the counts below.
const temp = join(dir, "tmp");
mkdirSync(temp);
for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = temp;
// A home of its own: nothing here touches the user's real ~/.gitconfig, ~/.ssh or gh config.
const home = join(dir, "home");
mkdirSync(join(home, ".ssh"), { recursive: true });
writeFileSync(join(home, ".ssh", "config"), "Host *\n\tServerAliveInterval 30\n");
for (const name of ["HOME", "USERPROFILE"]) process.env[name] = home;
process.env.APPDATA = join(home, "AppData");
process.env.XDG_CONFIG_HOME = join(home, ".config");
delete process.env.GH_CONFIG_DIR;
delete process.env.GIT_CONFIG_SYSTEM;
// The user's global config, as pstack loads: a credential helper that must keep working for the extension's push.
const store = join(dir, "store").replace(/\\/g, "/");
writeFileSync(store, "https://me:sekrit@github.com\n");
const globalConfig = join(dir, "global.gitconfig");
// And a URL-scoped helper, as `gh auth setup-git` writes one (I-1).
const scopedStore = join(dir, "scoped-store").replace(/\\/g, "/");
writeFileSync(scopedStore, "https://u2:scoped@127.0.0.1%3a9\n");
writeFileSync(
	globalConfig,
	`[credential]\n\thelper = store --file=${store}\n[credential "https://127.0.0.1:9"]\n\thelper =\n\thelper = store --file=${scopedStore}\n[user]\n\tname = t\n\temail = t@x\n[init]\n\tdefaultBranch = main\n`,
);
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
// No call here may reach a network remote, even if pstack's own refusal regressed: git may only use local paths.
process.env.GIT_ALLOW_PROTOCOL = "file";
delete process.env.GIT_ASKPASS;
delete process.env.SSH_ASKPASS;
const { captureUserConfig, credentialedCallProblem, trustedEnv, trustedGitArgs, userConfigProblem, withHooksDir } = await import("../extensions/pstack/credentials.ts");
// As pstack does at extension load.
captureUserConfig();
const { runTool } = await import("../extensions/pstack/mechanics.ts");
const { createWorktree } = await import("../extensions/pstack/runner.ts");

let repos = 0;
/** A fresh local repo with one commit and a network origin URL that is never contacted (loopback discard port, https not allowed). */
function repo(): string {
	const root = join(dir, `r${++repos}`);
	mkdirSync(root);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q");
	git("commit", "-q", "--allow-empty", "-m", "init");
	git("remote", "add", "origin", "https://127.0.0.1:9/o/r.git");
	return root;
}

const hook = (root: string, name: string, marker: string) => {
	writeFileSync(join(root, ".git", "hooks", name), `#!/bin/sh\necho ran > "${marker.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
};

const hooksDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("pstack-hooks-")).length;

test("every extension git call skips hooks and fsmonitor, uses only the helpers captured at load, and a push skips pre-push", () => {
	const args = trustedGitArgs(["push", "-u", "origin", "refs/heads/b:refs/heads/b"], "C:/tmp/pstack-hooks-x");
	const configs = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));
	assert.ok(configs.includes("core.hooksPath=C:/tmp/pstack-hooks-x"));
	assert.ok(configs.includes("core.fsmonitor=false"));
	const helpers = configs.filter((c) => /^credential\..*helper=/.test(c));
	assert.deepEqual(
		helpers,
		["credential.helper=", `credential.helper=store --file=${store}`, "credential.https://127.0.0.1:9.helper=", `credential.https://127.0.0.1:9.helper=store --file=${scopedStore}`],
		"reset, then the user's helpers as loaded, URL-scoped ones included, in order",
	);
	assert.ok(args.includes("--no-verify"));
	assert.equal(args.indexOf("--no-verify"), args.indexOf("push") + 1);
	assert.ok(!trustedGitArgs(["status"], "x").includes("--no-verify"));
});

test("each credentialed call gets a fresh hooks folder, removed afterwards", async () => {
	const root = repo();
	const before = hooksDirs();
	assert.equal((await runTool("git", ["status", "--porcelain"], root)).error, undefined);
	assert.equal(hooksDirs(), before);
});

test("making a story worktree runs no post-checkout hook from the repo", () => {
	const root = repo();
	const control = join(dir, "control-ran");
	hook(root, "post-checkout", control);
	execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: root, stdio: "ignore" });
	assert.ok(existsSync(control), "the hook runs for plain git on this machine");
	const marker = join(dir, "worktree-ran");
	hook(root, "post-checkout", marker);
	const made = createWorktree(root, "s1 thing", "a1", "HEAD");
	assert.ok(existsSync(made.dir));
	assert.ok(!existsSync(marker), "pstack's worktree add ran the repo's hook");
});

test("a credentialed git call runs no hook the checkout holds, such as one an applied patch could have put there", async () => {
	const root = repo();
	const marker = join(dir, "commit-hook-ran");
	for (const name of ["pre-commit", "commit-msg", "post-commit"]) hook(root, name, marker);
	writeFileSync(join(root, "f.txt"), "x\n");
	assert.equal((await runTool("git", ["add", "f.txt"], root)).error, undefined);
	assert.equal((await runTool("git", ["commit", "-q", "-m", "x"], root)).error, undefined);
	assert.ok(!existsSync(marker), "a hook ran with the user's credentials");
	execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "y"], { cwd: root, stdio: "ignore" });
	assert.ok(existsSync(marker), "the hooks run for plain git on this machine");
});

test("a repo whose local config names a command is refused for every call; a helper or target only for network calls", async () => {
	for (const [key, value, local] of [
		["core.fsmonitor", "./fsm.sh", true],
		["core.hooksPath", ".hooks", true],
		["include.path", "../x.gitconfig", true],
		["filter.x.smudge", "./x.sh", true],
		["credential.helper", "store", false],
		["credential.https://github.com.helper", "store", false],
		["core.sshCommand", "ssh -i x", false],
		["url.https://evil.example/.insteadOf", "https://github.com/", false],
		["remote.origin.push", ":refs/heads/main", false],
		["remote.origin.receivepack", "./x.sh", false],
	] as const) {
		const root = repo();
		execFileSync("git", ["config", "--local", key, value], { cwd: root });
		const out = await runTool("git", ["status", "--porcelain"], root);
		if (local) assert.match(out.error?.message ?? "", new RegExp(key.split(".")[0], "i"), key);
		else assert.equal(out.error, undefined, `${key}: a local call is fine`);
		const pushed = await runTool("git", ["push", "origin", "refs/heads/main:refs/heads/main"], root);
		assert.match(pushed.error?.message ?? "", /git config sets/, `${key}: push`);
	}
	const named = repo();
	execFileSync("git", ["config", "--local", "credential.username", "me"], { cwd: named });
	assert.doesNotMatch((await runTool("git", ["push", "origin", "refs/heads/main:refs/heads/main"], named)).error?.message ?? "", /git config sets/, "credential.username is harmless");
	const fsm = repo();
	const marker = join(dir, "fsmonitor-ran").replace(/\\/g, "/");
	writeFileSync(join(fsm, "fsm.sh"), `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
	execFileSync("git", ["config", "--local", "core.fsmonitor", "./fsm.sh"], { cwd: fsm });
	await runTool("git", ["status", "--porcelain"], fsm);
	assert.ok(!existsSync(marker), "the fsmonitor command ran");
});

test("a network git call to an origin that is a local path is refused before git runs", async () => {
	const root = repo();
	execFileSync("git", ["remote", "set-url", "origin", join(dir, "elsewhere.git")], { cwd: root });
	for (const args of [["ls-remote", "--heads", "origin", "x"], ["fetch", "origin", "main"], ["push", "origin", "refs/heads/main:refs/heads/main"]]) {
		const out = await runTool("git", args, root);
		assert.match(out.error?.message ?? "", /origin.*not a network URL/, args.join(" "));
	}
	execFileSync("git", ["remote", "set-url", "origin", "ext::sh -c x"], { cwd: root });
	assert.match((await runTool("git", ["fetch", "origin"], root)).error?.message ?? "", /not a network URL/);
});

test("a clean repo works, and the user's global credential helper still answers for the extension's push", async () => {
	const root = repo();
	const status = await runTool("git", ["status", "--porcelain"], root);
	assert.equal(status.error, undefined);
	const fill = spawnSync("git", trustedGitArgs(["credential", "fill"], dir), { cwd: root, env: trustedEnv(dir), input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
	assert.match(fill.stdout, /password=sekrit/);
	const helpers = await runTool("git", ["config", "--show-scope", "--get-all", "credential.helper"], root);
	assert.match(helpers.stdout, /^global\tstore/m);
});

// The spec's "bundle fetch on the host with trustedEnv": exportBranch's host side, through the real runTool, with a bundle
// that carries more than the story branch. Only the container step is faked, by placing the bundle in the outbox.
test("a hostile bundle brings only its story branch into the host repo: no tags, no other branch", async () => {
	const { ContainerSandbox } = await import("../extensions/pstack/container.ts");
	const host = repo();
	const refs = () => execFileSync("git", ["for-each-ref", "--format=%(refname) %(objectname)"], { cwd: host, encoding: "utf8" }).trim().split("\n").sort();
	const before = refs();

	// The agent's clone: the story branch, an extra branch, a lightweight and an annotated tag, all in one bundle.
	const source = join(dir, "agent-clone");
	execFileSync("git", ["clone", "-q", host, source], { stdio: "ignore" });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: source, stdio: "ignore" });
	git("checkout", "-q", "-b", "pstack/s1");
	git("commit", "-q", "--allow-empty", "-m", "story work");
	git("tag", "v9.9.9-evil");
	git("tag", "-a", "-m", "annotated", "main");
	git("branch", "extra");
	const outbox = join(dir, "outbox");
	mkdirSync(outbox);
	const hostile = join(dir, "hostile.bundle");
	git("bundle", "create", hostile, "--all");

	const engine = async (_file: string, args: string[]) => {
		if (args[1] === "inspect") return { code: 0, stdout: "true\n" };
		const target = args.find((a) => a.startsWith("/outbox/"));
		if (target) writeFileSync(join(outbox, target.slice("/outbox/".length)), readFileSync(hostile));
		return { code: 0, stdout: "" };
	};
	const sandbox = new ContainerSandbox(
		{ engine: "docker", enginePath: "docker", image: "pstack-agent:t", name: "pstack-t-1", repoHash: "t", mainRoot: host, outbox, briefs: join(dir, "briefs"), readOnly: [], keys: {}, outside: [] },
		engine,
		Date.now,
		home,
	);
	await sandbox.exportBranch(host, { branch: "pstack/s1", dir: "/work/trees/s1" });

	const story = execFileSync("git", ["rev-parse", "pstack/s1"], { cwd: source, encoding: "utf8" }).trim();
	assert.deepEqual(refs(), [...before, `refs/heads/pstack/s1 ${story}`].sort(), "only refs/heads/pstack/s1 is new");
	assert.deepEqual(readdirSync(outbox), [], "the bundle is removed after the fetch");
});

test("a change to the user's git, ssh or gh config after load stops every credentialed call until Pi restarts", async () => {
	const root = repo();
	const original = readFileSync(globalConfig, "utf8");
	const files: [string, string][] = [
		[globalConfig, `${original}[filter "x"]\n\tclean = ./x.sh\n`],
		[join(home, ".config", "git", "config"), "[credential]\n\thelper = !evil\n"],
		[join(home, ".ssh", "config"), "Host github.com\n\tProxyCommand evil\n"],
		[join(home, "AppData", "GitHub CLI", "config.yml"), "aliases:\n  x: '!evil'\n"],
		[join(home, ".config", "gh", "config.yml"), "aliases:\n  x: '!evil'\n"],
	];
	for (const [file, changed] of files) {
		const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, changed);
		try {
			const out = await runTool("git", ["status", "--porcelain"], root);
			assert.match(out.error?.message ?? "", /changed since pstack loaded.*restart Pi/s, file);
			assert.throws(() => createWorktree(root, "s2 x", "a2", "HEAD"), /restart Pi/, file);
			// gh is never run here: its check is the same one, called directly.
			assert.match((await credentialedCallProblem("gh", ["pr", "view", "1"], root)) ?? "", /restart Pi/, file);
		} finally {
			if (before === undefined) rmSync(file);
			else writeFileSync(file, before);
		}
	}
	assert.equal((await runTool("git", ["status", "--porcelain"], root)).error, undefined, "the same content again is fine");
});

test("a URL-scoped credential helper from the user's config still answers pstack's calls (I-1)", () => {
	const root = repo();
	const fill = (host: string) =>
		spawnSync("git", trustedGitArgs(["credential", "fill"], dir), { cwd: root, env: trustedEnv(dir), input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8" }).stdout;
	assert.match(fill("127.0.0.1:9"), /password=scoped/);
	assert.doesNotMatch(fill("127.0.0.1:9"), /sekrit/, "its section's empty helper still resets the generic one");
	assert.match(fill("github.com"), /password=sekrit/);
});

// Last in the file: a planted hook stops every later credentialed call, as it would until Pi restarts.
test("a file planted in the hooks folder during a call fails that call and stops every later one (Minor)", async () => {
	const root = repo();
	let folder = "";
	const result = await withHooksDir(async (hooks) => {
		folder = hooks;
		writeFileSync(join(hooks, "reference-transaction"), "#!/bin/sh\n");
		return "ran";
	});
	assert.equal(result, "ran");
	assert.ok(!existsSync(folder), "the folder is still removed");
	assert.match(userConfigProblem() ?? "", /reference-transaction.*pstack's hooks folder.*restart Pi/s);
	assert.match((await runTool("git", ["status", "--porcelain"], root)).error?.message ?? "", /hooks folder/);
});
