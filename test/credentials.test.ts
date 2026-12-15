import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The user's token as pstack loads: the extension's own calls keep it, agents never see it.
process.env.GH_TOKEN = "user-token";
const { emptyGhConfigDir, GIT_GUARDS, withoutCredentials } = await import("../extensions/pstack/credentials.ts");
const { runCommand, runTool } = await import("../extensions/pstack/mechanics.ts");
const { childEnv } = await import("../extensions/pstack/runner.ts");

const dir = mkdtempSync(join(tmpdir(), "pstack-creds-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("withoutCredentials drops the tokens, hides gh's config and clears git's credential helper", () => {
	const env = withoutCredentials(
		{ PATH: "/bin", GH_TOKEN: "a", github_token: "b", GH_ENTERPRISE_TOKEN: "c", GITHUB_ENTERPRISE_TOKEN: "d", GIT_ASKPASS: "x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "me" },
		"/empty",
	);
	for (const name of ["GH_TOKEN", "github_token", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS"]) assert.equal(env[name], undefined, name);
	assert.equal(env.PATH, "/bin");
	assert.equal(env.GH_CONFIG_DIR, "/empty");
	assert.equal(env.GIT_TERMINAL_PROMPT, "0");
	assert.equal(env.GCM_INTERACTIVE, "never");
	assert.equal(env.GIT_CONFIG_KEY_0, "user.name", "the user's own entries stay");
	const keys = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k)).map((k) => env[k]);
	assert.ok(keys.includes("credential.helper"));
	assert.equal(env[`GIT_CONFIG_VALUE_${keys.indexOf("credential.helper")}`], "");
	assert.equal(Number(env.GIT_CONFIG_COUNT), keys.length);
	assert.ok(env.GIT_SSH_COMMAND, "git cannot use the user's ssh keys");
});

test("the container's git guards are withoutCredentials' own, with no host value in them", () => {
	const env = withoutCredentials({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "me", GIT_SSH_COMMAND: "ssh -i key" }, "/empty");
	for (const [name, value] of Object.entries(GIT_GUARDS)) {
		const at = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/.exec(name);
		// withoutCredentials appends after the user's entries; the container has none, so its guards start at 0.
		const shifted = at ? `GIT_CONFIG_${at[1]}_${Number(at[2]) + 1}` : name;
		if (name === "GIT_CONFIG_COUNT") assert.equal(Number(env[name]), Number(value) + 1);
		else assert.equal(env[shifted], value, name);
	}
	assert.deepEqual(Object.keys(GIT_GUARDS).sort(), ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT"]);
});

test("git finds no stored credential under withoutCredentials", () => {
	const store = join(dir, "store").replace(/\\/g, "/");
	writeFileSync(store, "https://me:sekrit@github.com\n");
	const config = join(dir, "gitconfig");
	writeFileSync(config, `[credential]\n\thelper = store --file=${store}\n`);
	const base: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
	delete base.GIT_ASKPASS;
	delete base.SSH_ASKPASS;
	const fill = (env: NodeJS.ProcessEnv) => spawnSync("git", ["credential", "fill"], { cwd: dir, env, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
	assert.match(fill(base).stdout, /password=sekrit/, "the helper works without pstack's env");
	const stripped = fill(withoutCredentials(base, emptyGhConfigDir(dir)));
	assert.doesNotMatch(stripped.stdout, /sekrit/);
	assert.notEqual(stripped.status, 0);
});

test("the extension's own git and gh calls keep the saved credentials; model-written commands get none", async () => {
	delete process.env.GH_TOKEN;
	const own = await runTool(process.execPath, ["-e", "console.log(process.env.GH_TOKEN)"], dir);
	assert.equal(own.stdout.trim(), "user-token", "runTool uses the env saved at load, not process.env now");
	process.env.GH_TOKEN = "user-token";
	const model = await runCommand('echo "[$GH_TOKEN][$GH_CONFIG_DIR]"', dir, 30_000);
	assert.match(model.output, /^\[\]\[.+\]/);
});

test("every subagent starts without credentials", () => {
	const base = { PATH: "/bin", GH_TOKEN: "t", PSTACK_ROLE: "x", PSTACK_STAGE: "code", PSTACK_RESULT: "issues" };
	const plain = childEnv("a1", { label: "l", agent: "general", prompt: "", cwd: ".", readonly: true, background: false, depth: 0 }, base, "/empty");
	assert.equal(plain.GH_TOKEN, undefined);
	assert.equal(plain.GH_CONFIG_DIR, "/empty");
	assert.equal(plain.PSTACK_ROLE, undefined);
	assert.equal(plain.PSTACK_RESULT, undefined, "a role run's helper submits no result");
	assert.equal(plain.PSTACK_FORCE_MODEL, undefined, "a main-session helper picks its model");
	assert.equal(plain.PSTACK_SUBAGENT_ID, "a1");
	const role = childEnv(
		"a2",
		{ label: "l", agent: "code-writer", prompt: "", cwd: ".", readonly: false, background: false, depth: 0, role: "code-writer", model: "anthropic/claude-haiku-4-5", thinking: "low", env: { PSTACK_STAGE: "code" } },
		base,
		"/empty",
	);
	assert.equal(role.GH_TOKEN, undefined);
	assert.equal(role.PSTACK_STAGE, "code");
	assert.equal(role.PSTACK_FORCE_MODEL, "anthropic/claude-haiku-4-5", "the role's helpers run on its own model");
	assert.equal(role.PSTACK_FORCE_THINKING, "low");
	// The issue writer too, even with an old caller's credentials flag: it drafts the issues, and the extension creates them.
	const writer = { label: "l", agent: "issue-writer", prompt: "", cwd: ".", readonly: true, background: false, depth: 0, role: "issue-writer", env: { PSTACK_RESULT: "issues" }, credentials: true };
	const issues = childEnv("a3", writer, base, "/empty");
	assert.equal(issues.GH_TOKEN, undefined);
	assert.equal(issues.GH_CONFIG_DIR, "/empty");
});

test("the shared empty gh config folder is emptied again when anything was written into it", () => {
	const home = join(dir, "home");
	const ghDir = emptyGhConfigDir(home);
	writeFileSync(join(ghDir, "hosts.yml"), "github.com:\n  user: me\n");
	assert.equal(emptyGhConfigDir(home), ghDir);
	assert.deepEqual(readdirSync(ghDir), []);
});
