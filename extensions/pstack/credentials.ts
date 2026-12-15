// Agents run without GitHub credentials: the structural half of "pstack never merges a PR or deletes a remote branch".
// The extension pushes, opens PRs and creates issues itself (mechanics.ts, effects.ts) with the env saved here.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** The environment as pstack loaded, with the user's credentials. Only the extension's own git and gh calls use it. */
export const USER_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...process.env });

/** Environment names that carry a GitHub credential. sandbox/probe.mjs keeps its own copy, checked equal by a test. */
export const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"];

/** Git config entries added through GIT_CONFIG_COUNT: no credential helper, no askpass program. */
const GIT_CONFIG: [string, string][] = [
	["credential.helper", ""],
	["core.askPass", ""],
];

/** No prompt and no ssh for git: a push the remote guard missed has nothing to authenticate with. */
const GIT_NO_AUTH: [string, string][] = [
	["GIT_TERMINAL_PROMPT", "0"],
	// git runs this instead of ssh, so the user's ssh keys cannot push either.
	["GIT_SSH_COMMAND", "false"],
];

/** withoutCredentials' git guards as a whole environment of their own: the container's second layer, set by pstack. */
export const GIT_GUARDS: Readonly<Record<string, string>> = Object.freeze({
	...Object.fromEntries(GIT_NO_AUTH),
	GIT_CONFIG_COUNT: String(GIT_CONFIG.length),
	...Object.fromEntries(GIT_CONFIG.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
});

/** Deletes every spelling of `name`: Windows reads environment names case-insensitively. */
function drop(env: NodeJS.ProcessEnv, name: string): void {
	for (const key of Object.keys(env)) if (key.toUpperCase() === name) delete env[key];
}

function set(env: NodeJS.ProcessEnv, name: string, value: string): void {
	drop(env, name);
	env[name] = value;
}

/** A folder pstack owns that must stay empty. Anything written into it (a hosts.yml, a hook) is removed first. */
function emptyDir(dir: string): string {
	try {
		if (readdirSync(dir).length > 0) rmSync(dir, { recursive: true, force: true });
	} catch {
		// not there yet
	}
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** An empty gh config folder that pstack owns: gh finds no account or token in it. Checked again on every use. */
export function emptyGhConfigDir(home = homedir()): string {
	return emptyDir(join(home, ".pi", "agent", "pstack", "no-gh-config"));
}

/** A fresh, empty hooks folder for one credentialed call. The caller removes it afterwards (removeHooksDir). */
export function freshHooksDir(): string {
	return mkdtempSync(join(tmpdir(), "pstack-hooks-")).replace(/\\/g, "/");
}

/** What was found planted in a hooks folder after a call, if anything: it stops every later credentialed call. */
let plantedHooks: string | undefined;

/**
 * Removes a call's hooks folder, noting anything written into it while the call ran. Never throws: a folder that cannot
 * be removed (Windows EBUSY) is left behind, and is empty unless something was planted, which is noted.
 */
export function removeHooksDir(dir: string): void {
	try {
		const found = readdirSync(dir);
		if (found.length > 0) plantedHooks ??= `${found.join(", ")} in ${dir}`;
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Nothing to do: see above.
	}
}

/** Why pstack runs no more credentialed calls because a hooks folder had something planted in it, if one did. */
export function plantedHooksProblem(): string | undefined {
	if (!plantedHooks) return undefined;
	return `something wrote ${plantedHooks}, pstack's hooks folder, while one of its git calls ran. An agent may be trying to run a hook with your credentials, so pstack runs no more git or gh with them until you check and restart Pi.`;
}

/** Runs `fn` with a fresh hooks folder, and removes the folder when `fn` (or its promise) is done. */
export function withHooksDir<T>(fn: (hooks: string) => T): T {
	const hooks = freshHooksDir();
	let result: T;
	try {
		result = fn(hooks);
	} catch (error) {
		removeHooksDir(hooks);
		throw error;
	}
	if (result instanceof Promise) return result.finally(() => removeHooksDir(hooks)) as T;
	removeHooksDir(hooks);
	return result;
}

/** Appends git config entries through GIT_CONFIG_COUNT, keeping any already there. */
function addGitConfig(out: NodeJS.ProcessEnv, entries: [string, string][]): void {
	const countKey = Object.keys(out).find((key) => key.toUpperCase() === "GIT_CONFIG_COUNT");
	const count = Number.parseInt((countKey && out[countKey]) || "0", 10);
	const first = Number.isInteger(count) && count > 0 ? count : 0;
	entries.forEach(([key, value], i) => {
		set(out, `GIT_CONFIG_KEY_${first + i}`, key);
		set(out, `GIT_CONFIG_VALUE_${first + i}`, value);
	});
	set(out, "GIT_CONFIG_COUNT", String(first + entries.length));
}

/** Config that overrides the repository's own for the extension's git calls: no hooks, no fsmonitor, no mirror push. */
const trustedConfig = (hooks: string): [string, string][] => [
	["core.hooksPath", hooks],
	["core.fsmonitor", "false"],
	["remote.origin.mirror", "false"],
];

/**
 * The env for the extension's own git and gh calls: the user's credentials, no prompts, and the trusted config, which
 * also reaches the git that gh runs.
 */
export function trustedEnv(hooks: string): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...USER_ENV };
	addGitConfig(out, trustedConfig(hooks));
	set(out, "GIT_TERMINAL_PROMPT", "0");
	set(out, "GH_PROMPT_DISABLED", "1");
	return out;
}

/**
 * git arguments for an extension call: the trusted config up front, the credential helpers as they were when pstack
 * loaded (a reset, then each one, so no helper added since runs), and --no-verify on a push.
 */
export function trustedGitArgs(args: string[], hooks: string): string[] {
	const out = [...args];
	let at = 0;
	while (at < out.length && out[at].startsWith("-")) at += out[at] === "-C" || out[at] === "-c" ? 2 : 1;
	if (out[at] === "push" && !out.includes("--no-verify")) out.splice(at + 1, 0, "--no-verify");
	// An empty credential.helper on the command line clears every helper git collected from its files, URL-scoped ones too.
	const helpers: [string, string][] = [["credential.helper", ""], ...userConfig().helpers];
	return [...[...trustedConfig(hooks), ...helpers].flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...out];
}

// ---- the user's own config, as it was when pstack loaded ----

interface UserConfig {
	/** Each watched file and a hash of its content ("absent" when missing). */
	files: Map<string, string>;
	/** The credential helper entries git read outside any repository, as [key, value], in order. */
	helpers: [string, string][];
}

let loaded: UserConfig | undefined;

function hashFile(file: string): string {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return "absent";
	}
}

/** git config outside any repository (system, global and their includes), from the user's home. */
function globalListing(home: string): string {
	try {
		return execFileSync("git", ["config", "--list", "--show-origin", "-z"], { cwd: home, env: { ...USER_ENV }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	} catch {
		return "";
	}
}

/**
 * The files whose content decides what the extension's credentialed git and gh calls run: git's system, global and XDG
 * config with their includes and the global attributes file, ~/.ssh/config, and gh's config.yml.
 */
function watchedFiles(listing: string, home: string): string[] {
	const files = new Set<string>();
	const xdg = USER_ENV.XDG_CONFIG_HOME || join(home, ".config");
	files.add(USER_ENV.GIT_CONFIG_GLOBAL || join(home, ".gitconfig"));
	files.add(join(xdg, "git", "config"));
	files.add(join(xdg, "git", "attributes"));
	if (USER_ENV.GIT_CONFIG_SYSTEM) files.add(USER_ENV.GIT_CONFIG_SYSTEM);
	const tokens = listing.split("\0");
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		if (tokens[i].startsWith("file:")) files.add(tokens[i].slice(5));
		const [key, value] = tokens[i + 1].split("\n");
		if (key.toLowerCase() === "core.attributesfile" && value) files.add(value.replace(/^~(?=[\\/])/, home));
	}
	files.add(join(home, ".ssh", "config"));
	if (USER_ENV.GH_CONFIG_DIR) files.add(join(USER_ENV.GH_CONFIG_DIR, "config.yml"));
	if (USER_ENV.APPDATA) files.add(join(USER_ENV.APPDATA, "GitHub CLI", "config.yml"));
	files.add(join(xdg, "gh", "config.yml"));
	return [...files];
}

/**
 * The credential helper entries git read outside any repository, `credential.helper` and URL-scoped
 * `credential.<url>.helper` alike, in order, empty resets included, to replay after pstack's reset.
 */
function helpersFrom(listing: string): [string, string][] {
	const helpers: [string, string][] = [];
	const tokens = listing.split("\0");
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const [key, value = ""] = tokens[i + 1].split("\n");
		if (/^credential\.(.+\.)?helper$/i.test(key)) helpers.push([key, value]);
	}
	return helpers;
}

/** The user's config as it is now. */
function readUserConfig(): UserConfig {
	const home = homedir();
	const listing = globalListing(home);
	return { files: new Map(watchedFiles(listing, home).map((file) => [file, hashFile(file)])), helpers: helpersFrom(listing) };
}

/** Records the user's git, ssh and gh config. pstack calls it at extension load; later calls keep the first record. */
export function captureUserConfig(): void {
	loaded ??= readUserConfig();
}

function userConfig(): UserConfig {
	captureUserConfig();
	return loaded as UserConfig;
}

/** Why the user's config is no longer what pstack loaded with, if it changed. */
export function userConfigProblem(): string | undefined {
	const planted = plantedHooksProblem();
	if (planted) return planted;
	const changed = [...userConfig().files].filter(([file, hash]) => hashFile(file) !== hash).map(([file]) => file);
	if (changed.length === 0) return undefined;
	return `your git, ssh or gh config changed since pstack loaded (${changed.join(", ")}). An agent can write these files, and they decide what pstack's git and gh calls run with your credentials, so pstack runs none until you check the change and restart Pi.`;
}

/**
 * Repository-level config that runs a command in any git call (fsmonitor, hooks, filters, includes): refused for every
 * credentialed call. Config that sends credentials or pushes somewhere else: refused for network calls and gh.
 */
const REPO_COMMANDS = /^(core\.(hookspath|fsmonitor|alternaterefscommand)|filter\..*|include\.path|includeif\..*|diff\.external|gpg\..*)$/i;
const REPO_TARGETS =
	/^(credential\.(.*\.)?helper|core\.(sshcommand|askpass|gitproxy)|url\..*|remote\..+\.(receivepack|uploadpack|push|pushurl|mirror|proxy|vcs|tagopt)|protocol\..*|ssh\..*|uploadpack\..*|push\..*|http\..*(proxy|extraheader|cookiefile|sslcert|sslkey))$/i;

/** Why the repository's local config is not safe for a credentialed call, from `git config --list --show-scope -z`. */
export function repoConfigProblem(listing: string, network = true): string | undefined {
	const tokens = listing.split("\0");
	const bad = new Set<string>();
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const scope = tokens[i];
		const key = tokens[i + 1].split("\n")[0];
		if ((scope === "local" || scope === "worktree") && (REPO_COMMANDS.test(key) || (network && REPO_TARGETS.test(key)))) bad.add(key);
	}
	if (bad.size === 0) return undefined;
	const keys = [...bad].join(", ");
	return `the repository's own git config sets ${keys}, which could run a command or send your credentials elsewhere, so pstack runs no git or gh with your credentials here. Check it, then remove it (git config --local --unset <key>) if you did not set it.`;
}

/** Git subcommands that reach the remote. */
const NETWORK = new Set(["push", "fetch", "pull", "ls-remote", "remote"]);

/** Why an origin URL is not a network URL (a local path, file:, or a transport helper such as ext::), if it is not one. */
export function remoteUrlProblem(url: string): string | undefined {
	const network = /^(https?:\/\/[^\s/]+|ssh:\/\/|git:\/\/|[\w.-]+@[\w.-]+:(?!\/))/i.test(url) && !url.includes("::");
	return network ? undefined : `origin is ${url}, not a network URL, so pstack does not run git with your credentials against it`;
}

const listOptions = (cwd: string, hooks: string) => ({ cwd, env: trustedEnv(hooks), encoding: "utf8" as const, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });

/**
 * The check before a credentialed git or gh call in `cwd`: the user's config unchanged since load, the repository's local
 * config, and for a network call or gh, origin's URLs.
 */
export function credentialedCallProblem(file: string, args: string[], cwd: string): Promise<string | undefined> {
	const user = userConfigProblem();
	if (user) return Promise.resolve(user);
	return withHooksDir(async (hooks) => {
		const run = (gitArgs: string[]) =>
			new Promise<string | undefined>((resolve) => {
				execFile("git", trustedGitArgs(gitArgs, hooks), listOptions(cwd, hooks), (error, stdout) => resolve(error ? undefined : String(stdout)));
			});
		const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-C" && args[i - 1] !== "-c");
		const network = file === "gh" || NETWORK.has(sub ?? "");
		const listing = await run(["config", "--list", "--show-scope", "-z"]);
		// Not a repository: git itself will say so.
		if (listing === undefined) return undefined;
		const config = repoConfigProblem(listing, network);
		if (config) return config;
		if (!network) return undefined;
		const urls = `${(await run(["remote", "get-url", "--all", "origin"])) ?? ""}\n${(await run(["remote", "get-url", "--push", "--all", "origin"])) ?? ""}`;
		for (const url of urls.split(/\r?\n/).map((u) => u.trim()).filter(Boolean)) {
			const problem = remoteUrlProblem(url);
			if (problem) return problem;
		}
		return undefined;
	});
}

/** The same check for synchronous, local callers (the worktree code). Throws the problem. */
export function assertTrustedRepo(cwd: string, hooks: string): void {
	const user = userConfigProblem();
	if (user) throw new Error(user);
	let listing: string;
	try {
		listing = execFileSync("git", trustedGitArgs(["config", "--list", "--show-scope", "-z"], hooks), { ...listOptions(cwd, hooks), stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return;
	}
	const problem = repoConfigProblem(listing, false);
	if (problem) throw new Error(problem);
}

/**
 * `env` without GitHub credentials: no tokens, gh pointed at an empty config folder, git's credential helpers cleared,
 * no prompts, and no ssh for git, so a push or an API call that the remote guard missed has nothing to authenticate with.
 */
export function withoutCredentials(env: NodeJS.ProcessEnv, ghConfigDir: string): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env };
	for (const name of TOKEN_VARS) drop(out, name);
	addGitConfig(out, GIT_CONFIG);
	set(out, "GH_CONFIG_DIR", ghConfigDir);
	set(out, "GCM_INTERACTIVE", "never");
	set(out, "GH_PROMPT_DISABLED", "1");
	for (const [name, value] of GIT_NO_AUTH) set(out, name, value);
	return out;
}
