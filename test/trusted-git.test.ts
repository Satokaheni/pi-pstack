// The extension's own git and gh calls hold the user's credentials, so they must run nothing an agent can write:
// no hooks, no fsmonitor, no repo-level credential helper, ssh command, URL rewrite or refspec, no local "remote".
// Everything here is local: no call reaches a network remote.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pstack-trusted-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// The user's global config, as pstack loads: a credential helper that must keep working for the extension's push.
const store = join(dir, "store").replace(/\\/g, "/");
writeFileSync(store, "https://me:sekrit@github.com\n");
const globalConfig = join(dir, "global.gitconfig");
writeFileSync(globalConfig, `[credential]\n\thelper = store --file=${store}\n[user]\n\tname = t\n\temail = t@x\n[init]\n\tdefaultBranch = main\n`);
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
// No call here may reach a network remote, even if pstack's own refusal regressed: git may only use local paths.
process.env.GIT_ALLOW_PROTOCOL = "file";
delete process.env.GIT_ASKPASS;
delete process.env.SSH_ASKPASS;
const { emptyHooksDir, trustedEnv, trustedGitArgs } = await import("../extensions/pstack/credentials.ts");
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

test("every extension git call skips hooks and fsmonitor, and a push skips its pre-push hook", () => {
	const args = trustedGitArgs(["push", "-u", "origin", "refs/heads/b:refs/heads/b"]);
	const configs = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));
	assert.ok(configs.some((c) => c.startsWith("core.hooksPath=")));
	assert.ok(configs.includes("core.fsmonitor=false"));
	assert.ok(args.includes("--no-verify"));
	assert.equal(args.indexOf("--no-verify"), args.indexOf("push") + 1);
	assert.ok(!trustedGitArgs(["status"]).includes("--no-verify"));
	assert.deepEqual(readdirSync(emptyHooksDir()), [], "the hooks folder is empty");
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

test("a repo whose local config names a command, helper or target is refused before git runs", async () => {
	for (const [key, value] of [
		["core.fsmonitor", "./fsm.sh"],
		["credential.helper", "store"],
		["core.sshCommand", "ssh -i x"],
		["core.hooksPath", ".hooks"],
		["url.https://evil.example/.insteadOf", "https://github.com/"],
		["remote.origin.push", ":refs/heads/main"],
		["remote.origin.receivepack", "./x.sh"],
		["include.path", "../x.gitconfig"],
		["filter.x.smudge", "./x.sh"],
	]) {
		const root = repo();
		execFileSync("git", ["config", "--local", key, value], { cwd: root });
		const out = await runTool("git", ["status", "--porcelain"], root);
		assert.ok(out.error, key);
		assert.match(out.error.message, new RegExp(key.split(".")[0], "i"), key);
		const pushed = await runTool("git", ["push", "origin", "refs/heads/main:refs/heads/main"], root);
		assert.ok(pushed.error, `${key}: push`);
	}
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
	const fill = spawnSync("git", trustedGitArgs(["credential", "fill"]), { cwd: root, env: trustedEnv(), input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
	assert.match(fill.stdout, /password=sekrit/);
	const helpers = await runTool("git", ["config", "--show-scope", "--get-all", "credential.helper"], root);
	assert.match(helpers.stdout, /^global\tstore/m);
});
