// Agents run without GitHub credentials: the structural half of "pstack never merges a PR or deletes a remote branch".
// The extension pushes and opens PRs itself (mechanics.ts, effects.ts) with the env saved here; the issue writer is the one
// credentialed role, and its bash runs only its gh commands (orchestrator-mode.ts issueWriterProblem).
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The environment as pstack loaded, with the user's credentials. Only the extension's own git and gh calls use it. */
export const USER_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...process.env });

const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"];

/** Git config entries added through GIT_CONFIG_COUNT: no credential helper, no askpass program. */
const GIT_CONFIG: [string, string][] = [
	["credential.helper", ""],
	["core.askPass", ""],
];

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

/** An empty hooks folder that pstack owns: the extension's own git calls run no hook. */
export function emptyHooksDir(home = homedir()): string {
	return emptyDir(join(home, ".pi", "agent", "pstack", "no-hooks")).replace(/\\/g, "/");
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
const TRUSTED_CONFIG = (): [string, string][] => [
	["core.hooksPath", emptyHooksDir()],
	["core.fsmonitor", "false"],
	["remote.origin.mirror", "false"],
];

/**
 * The env for the extension's own git and gh calls: the user's credentials, no prompts, and the trusted config, which
 * also reaches the git that gh runs.
 */
export function trustedEnv(): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...USER_ENV };
	addGitConfig(out, TRUSTED_CONFIG());
	set(out, "GIT_TERMINAL_PROMPT", "0");
	set(out, "GH_PROMPT_DISABLED", "1");
	return out;
}

/** git arguments for an extension call: the trusted config up front, and --no-verify on a push. */
export function trustedGitArgs(args: string[]): string[] {
	const out = [...args];
	let at = 0;
	while (at < out.length && out[at].startsWith("-")) at += out[at] === "-C" || out[at] === "-c" ? 2 : 1;
	if (out[at] === "push" && !out.includes("--no-verify")) out.splice(at + 1, 0, "--no-verify");
	return [...TRUSTED_CONFIG().flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...out];
}

/**
 * Repository-level config an agent could have written that would make a credentialed git call run its command, use its
 * credential helper or ssh command, or push or fetch somewhere else. pstack runs no git with credentials while it is set.
 */
const UNTRUSTED_REPO_CONFIG =
	/^(credential\..*|core\.(sshcommand|askpass|hookspath|fsmonitor|gitproxy|alternaterefscommand)|filter\..*|url\..*|remote\..+\.(receivepack|uploadpack|push|pushurl|mirror|proxy|vcs|tagopt)|protocol\..*|include\.path|includeif\..*|diff\.external|ssh\..*|gpg\..*|uploadpack\..*|push\..*|http\..*(proxy|extraheader|cookiefile|sslcert|sslkey))$/i;

/** Why the repository's local config is not safe for a credentialed call, from `git config --list --show-scope -z`. */
export function repoConfigProblem(listing: string): string | undefined {
	const tokens = listing.split("\0");
	const bad = new Set<string>();
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const scope = tokens[i];
		const key = tokens[i + 1].split("\n")[0];
		if ((scope === "local" || scope === "worktree") && UNTRUSTED_REPO_CONFIG.test(key)) bad.add(key);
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

const listArgs = (cwd: string) => ({ cwd, env: trustedEnv(), encoding: "utf8" as const, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });

/** The repo check before a credentialed git or gh call in `cwd`: its local config, and for a network call, origin's URLs. */
export async function trustedRepoProblem(file: string, args: string[], cwd: string): Promise<string | undefined> {
	const run = (gitArgs: string[]) =>
		new Promise<string | undefined>((resolve) => {
			execFile("git", trustedGitArgs(gitArgs), listArgs(cwd), (error, stdout) => resolve(error ? undefined : String(stdout)));
		});
	const listing = await run(["config", "--list", "--show-scope", "-z"]);
	// Not a repository: git itself will say so.
	if (listing === undefined) return undefined;
	const config = repoConfigProblem(listing);
	if (config) return config;
	const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-C" && args[i - 1] !== "-c");
	if (file !== "gh" && !NETWORK.has(sub ?? "")) return undefined;
	const urls = `${(await run(["remote", "get-url", "--all", "origin"])) ?? ""}\n${(await run(["remote", "get-url", "--push", "--all", "origin"])) ?? ""}`;
	for (const url of urls.split(/\r?\n/).map((u) => u.trim()).filter(Boolean)) {
		const problem = remoteUrlProblem(url);
		if (problem) return problem;
	}
	return undefined;
}

/** trustedRepoProblem for synchronous callers (the worktree code). Throws the problem. */
export function assertTrustedRepo(cwd: string): void {
	let listing: string;
	try {
		listing = execFileSync("git", trustedGitArgs(["config", "--list", "--show-scope", "-z"]), { ...listArgs(cwd), stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return;
	}
	const problem = repoConfigProblem(listing);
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
	set(out, "GIT_TERMINAL_PROMPT", "0");
	set(out, "GCM_INTERACTIVE", "never");
	set(out, "GH_PROMPT_DISABLED", "1");
	// git runs this instead of ssh, so the user's ssh keys cannot push either.
	set(out, "GIT_SSH_COMMAND", "false");
	return out;
}
