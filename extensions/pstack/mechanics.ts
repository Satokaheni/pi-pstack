import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE_BRANCHES, type PushContext } from "./orchestrator-mode.ts";
import { credentialedCallProblem, emptyGhConfigDir, trustedEnv, trustedGitArgs, plantedHooksProblem, USER_ENV, withHooksDir, withoutCredentials } from "./credentials.ts";
import type { EpicState, StoryState } from "./epic.ts";

export const MAX_OUTPUT = 64 * 1024;

export interface CommandResult {
	code: number | null;
	output: string;
	timedOut: boolean;
}

let bashPath: string | null | undefined;

/** The bash to use, or null for the platform shell. On Windows never the WSL launcher under System32. */
function findBash(): string | null {
	if (bashPath !== undefined) return bashPath;
	bashPath = null;
	if (process.platform === "win32") {
		const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		if (existsSync(gitBash)) {
			bashPath = gitBash;
		} else {
			const probe = spawnSync("where", ["bash"], { encoding: "utf8" });
			const found = probe.status === 0 ? String(probe.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
			bashPath = found.find((p) => !/\\windows\\system32\\/i.test(p)) ?? null;
		}
	} else {
		bashPath = spawnSync("which", ["bash"], { stdio: "ignore" }).status === 0 ? "bash" : null;
	}
	return bashPath;
}

function killTree(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		if (process.platform === "win32") {
			spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
		} else {
			process.kill(-pid, "SIGKILL");
		}
	} catch {
		// the process already exited
	}
}

/**
 * Runs a shell command, merging stdout and stderr (last 64 KiB kept). Never rejects.
 * The commands are model-written (review proofs, test commands), so they run without GitHub credentials.
 */
export function runCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
	return new Promise((resolve) => {
		let settled = false;
		let output = "";
		let timedOut = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({ code, output: output.slice(-MAX_OUTPUT), timedOut });
		};
		const append = (chunk: string) => {
			output += chunk;
			if (output.length > MAX_OUTPUT * 2) output = output.slice(-MAX_OUTPUT);
		};
		try {
			const bash = findBash();
			const env = withoutCredentials(USER_ENV, emptyGhConfigDir());
			const base = { cwd, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
			const child = bash ? spawn(bash, ["-c", command], base) : spawn(command, { ...base, shell: true });
			child.stdout?.setEncoding("utf8").on("data", append);
			child.stderr?.setEncoding("utf8").on("data", append);
			child.on("error", (error) => {
				output += error.message;
				finish(null);
			});
			child.on("close", (code) => finish(timedOut ? null : code));
			timer = setTimeout(() => {
				timedOut = true;
				killTree(child.pid);
				// A descendant that escaped the tree can hold the pipes open; do not wait for close forever.
				setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
					finish(null);
				}, 2000).unref();
			}, timeoutMs);
		} catch (error) {
			output = error instanceof Error ? error.message : String(error);
			finish(null);
		}
	});
}

function proofMethodLine(story: StoryState): string | undefined {
	const plan = story.plan;
	if (!plan) return undefined;
	if (plan.proofMethod === "none") return `Method: none. Reason: ${plan.proofDetail}`;
	return `Method: ${plan.proofMethod} (${plan.proofDetail})`;
}

export function prBody(_epic: EpicState, story: StoryState, reviewSummary: string, proofSummary: string): string {
	const lines = [
		"## Story",
		"",
		story.spec.title,
		"",
		...story.spec.acceptance.map((criterion) => `- ${criterion}`),
		"",
		"## Runtime proof",
		"",
	];
	const method = proofMethodLine(story);
	if (method) lines.push(method, "");
	lines.push(proofSummary, "", "## Reviews", "", reviewSummary);
	if (story.issue !== undefined) lines.push("", `Closes #${story.issue}`);
	return lines.join("\n");
}

export interface ToolOutput {
	stdout: string;
	stderr: string;
	error?: Error;
}

/** Runs git or gh with the user's saved credentials, no prompts and a 120 s timeout. Never rejects: a failure is in `error`. */
export async function runTool(file: string, args: string[], cwd: string): Promise<ToolOutput> {
	// git and gh run with the user's credentials: first make sure the repository cannot hand them a command or a target.
	const git = file === "git";
	if (git || file === "gh") {
		const problem = await credentialedCallProblem(file, args, cwd);
		if (problem) return { stdout: "", stderr: "", error: new Error(problem) };
	}
	// A fresh, randomly named hooks folder per call, removed afterwards. Anything planted in it during the call is noted
	// on removal: the call then fails, and so does every later one.
	const out = await withHooksDir((hooks) => new Promise<ToolOutput>((resolve) => {
		execFile(file, git ? trustedGitArgs(args, hooks) : args, { cwd, env: trustedEnv(hooks), timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
			resolve({ stdout: String(stdout), stderr: String(stderr), error: error ?? undefined });
		});
	}));
	const planted = plantedHooksProblem();
	return planted ? { ...out, error: new Error(planted) } : out;
}

export interface OpenPrOptions {
	cwd: string;
	branch: string;
	base: string;
	title: string;
	body: string;
	draft: boolean;
}

/** Pushes the branch and opens a PR with gh. Returns the PR URL. Never merges. */
export async function openPr(opts: OpenPrOptions): Promise<string> {
	// An explicit refspec: no remote.origin.push mapping applies, and --no-verify runs no pre-push hook.
	const push = await runTool("git", ["push", "--no-verify", "-u", "origin", `refs/heads/${opts.branch}:refs/heads/${opts.branch}`], opts.cwd);
	if (push.error) throw new Error(`git push failed: ${push.stderr}${push.stdout}${push.error.message}`.trim());
	const dir = mkdtempSync(join(tmpdir(), "pstack-pr-"));
	try {
		const bodyFile = join(dir, "body.md");
		writeFileSync(bodyFile, opts.body);
		const args = ["pr", "create", "--base", opts.base, "--head", opts.branch, "--title", opts.title, "--body-file", bodyFile];
		if (opts.draft) args.push("--draft");
		const pr = await runTool("gh", args, opts.cwd);
		if (pr.error) throw new Error(`gh pr create failed: ${pr.stderr}${pr.stdout}${pr.error.message}`.trim());
		const url = pr.stdout.trim().split(/\s+/).reverse().find((word) => word.startsWith("https://"));
		if (!url) throw new Error(`gh pr create printed no PR URL: ${pr.stdout}${pr.stderr}`.trim());
		return url;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** A local git read in `cwd` (no hooks, no fsmonitor), or undefined when it fails. */
function localGit(args: string[], cwd: string): string | undefined {
	try {
		return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
	} catch {
		return undefined;
	}
}

/**
 * The push context for the user's own session in `cwd`. Each push is checked in the repository git runs it in: its
 * origin/HEAD branch (or the usual base names), the branch checked out, and its push mappings. Local reads only.
 */
export function pushContextFor(cwd: string): PushContext {
	return {
		cwd,
		repo(dir, options) {
			if (!existsSync(dir)) return `${dir} does not exist`;
			const git = (args: string[]) => localGit([...options, ...args], dir);
			if (git(["rev-parse", "--git-dir"]) === undefined) return `${dir} is not a git repository`;
			const head = git(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])?.replace(/^origin\//, "");
			const current = git(["symbolic-ref", "--short", "-q", "HEAD"]);
			const mappings = git(["config", "--show-scope", "--get-regexp", "^remote\\..*\\.(push|mirror)$|^push\\.default$"]);
			return { base: head ? [head] : [...BASE_BRANCHES], current: current || undefined, mappings: mappings || undefined };
		},
	};
}
