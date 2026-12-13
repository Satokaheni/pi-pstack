// Agents run without GitHub credentials: the structural half of "pstack never merges a PR or deletes a remote branch".
// The extension pushes and opens PRs itself (mechanics.ts, effects.ts) with the env saved here; the issue writer is the one
// credentialed role, and its bash runs only its gh commands (orchestrator-mode.ts issueWriterProblem).
import { mkdirSync } from "node:fs";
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

/** An empty gh config folder that pstack owns: gh finds no account or token in it. */
export function emptyGhConfigDir(home = homedir()): string {
	const dir = join(home, ".pi", "agent", "pstack", "no-gh-config");
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * `env` without GitHub credentials: no tokens, gh pointed at an empty config folder, git's credential helpers cleared,
 * no prompts, and no ssh for git, so a push or an API call that the remote guard missed has nothing to authenticate with.
 */
export function withoutCredentials(env: NodeJS.ProcessEnv, ghConfigDir: string): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env };
	for (const name of TOKEN_VARS) drop(out, name);
	const countKey = Object.keys(out).find((key) => key.toUpperCase() === "GIT_CONFIG_COUNT");
	const count = Number.parseInt((countKey && out[countKey]) || "0", 10);
	const first = Number.isInteger(count) && count > 0 ? count : 0;
	GIT_CONFIG.forEach(([key, value], i) => {
		set(out, `GIT_CONFIG_KEY_${first + i}`, key);
		set(out, `GIT_CONFIG_VALUE_${first + i}`, value);
	});
	set(out, "GIT_CONFIG_COUNT", String(first + GIT_CONFIG.length));
	set(out, "GH_CONFIG_DIR", ghConfigDir);
	set(out, "GIT_TERMINAL_PROMPT", "0");
	set(out, "GCM_INTERACTIVE", "never");
	set(out, "GH_PROMPT_DISABLED", "1");
	// git runs this instead of ssh, so the user's ssh keys cannot push either.
	set(out, "GIT_SSH_COMMAND", "false");
	return out;
}
