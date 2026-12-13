import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpicState, StoryState } from "./epic.ts";

const MAX_OUTPUT = 64 * 1024;

export interface CommandResult {
	code: number | null;
	output: string;
	timedOut: boolean;
}

let bashChecked: boolean | undefined;

function hasBash(): boolean {
	if (bashChecked === undefined) {
		const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["bash"], { stdio: "ignore" });
		bashChecked = probe.status === 0;
	}
	return bashChecked;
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

/** Runs a shell command, merging stdout and stderr (last 64 KiB kept). Never rejects. */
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
		const append = (chunk: Buffer) => {
			output += chunk.toString();
			if (output.length > MAX_OUTPUT * 2) output = output.slice(-MAX_OUTPUT);
		};
		try {
			const useBash = hasBash();
			const child = useBash
				? spawn("bash", ["-c", command], { cwd, detached: process.platform !== "win32", windowsHide: true })
				: spawn(command, { cwd, shell: true, detached: process.platform !== "win32", windowsHide: true });
			child.stdout?.on("data", append);
			child.stderr?.on("data", append);
			child.on("error", (error) => {
				output += error.message;
				finish(null);
			});
			child.on("close", (code) => finish(timedOut ? null : code));
			timer = setTimeout(() => {
				timedOut = true;
				killTree(child.pid);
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

function run(file: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string; error?: Error }> {
	return new Promise((resolve) => {
		execFile(file, args, { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
			resolve({ stdout: String(stdout), stderr: String(stderr), error: error ?? undefined });
		});
	});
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
	const push = await run("git", ["push", "-u", "origin", opts.branch], opts.cwd);
	if (push.error) throw new Error(`git push failed: ${push.stderr}${push.stdout}${push.error.message}`.trim());
	const dir = mkdtempSync(join(tmpdir(), "pstack-pr-"));
	try {
		const bodyFile = join(dir, "body.md");
		writeFileSync(bodyFile, opts.body);
		const args = ["pr", "create", "--base", opts.base, "--head", opts.branch, "--title", opts.title, "--body-file", bodyFile];
		if (opts.draft) args.push("--draft");
		const pr = await run("gh", args, opts.cwd);
		if (pr.error) throw new Error(`gh pr create failed: ${pr.stderr}${pr.stdout}${pr.error.message}`.trim());
		const url = pr.stdout.trim().split(/\s+/).reverse().find((word) => word.startsWith("http"));
		return url ?? pr.stdout.trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
