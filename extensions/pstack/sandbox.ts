// Where agent-facing work runs: every command, git read, worktree and Pi run an agent touches goes through a Sandbox.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { OrchestratorDeps } from "./effects.ts";
import type { CommandResult, ToolOutput } from "./mechanics.ts";

export type SandboxMode = "plain" | "container";

export interface Tree {
	branch: string;
	dir: string;
}

export interface PiLaunch {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	cleanup(): void;
}

export interface Sandbox {
	readonly mode: SandboxMode;
	status(): string;
	runCommand(command: string, dir: string, timeoutMs: number): Promise<CommandResult>;
	/** A local, credential-free git read in an agent tree (status, rev-list, rev-parse). */
	git(args: string[], dir: string): Promise<ToolOutput>;
	createWorktree(mainRoot: string, label: string, id: string, base?: string): Promise<Tree>;
	/** Undefined on success, else what failed. */
	removeWorktree(mainRoot: string, tree: Tree): Promise<string | undefined>;
	/** Makes `tree.branch` in the host repo match the agent tree. Throws with the reason. */
	exportBranch(mainRoot: string, tree: Tree, since?: string): Promise<void>;
	/** `files` maps a name (task.md, agent.md) to content; `args` builds Pi's arguments from the paths they got. Rejects with why the run cannot start. */
	launchPi(runId: string, files: Record<string, string>, cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch>;
	/** Never rejects. `exited` says whether the local process has exited, so its pid is not signalled after reuse. */
	stopRun(runId: string, pid: number | undefined, exited?: () => boolean): Promise<void>;
	/** Copies the epic folder's agent-written files to the host epic folder. */
	syncEpic(mainRoot: string, slug: string): Promise<void>;
	/** The path an agent sees for a host path; the host path itself in plain mode. Throws for a path outside the mounts. */
	toSandboxPath(hostPath: string): string;
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
	if (script && !bunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return { command: process.execPath, args };
	return { command: "pi", args };
}

const failure = (out: ToolOutput): string => `${out.stderr}${out.stdout}`.trim() || (out.error as Error).message;

/** Stops a local process tree: taskkill on Windows, else TERM and then KILL after 5 s. Never throws. */
export function killLocal(pid: number | undefined, exited?: () => boolean): void {
	// An exited process's pid may already belong to another process.
	if (pid === undefined || exited?.()) return;
	if (process.platform === "win32") {
		spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
		return;
	}
	// A process that already exited has nothing to stop.
	const kill = (signal: NodeJS.Signals): boolean => {
		try {
			return process.kill(pid, signal);
		} catch {
			return false;
		}
	};
	if (!kill("SIGTERM")) return;
	setTimeout(() => {
		if (!exited?.()) kill("SIGKILL");
	}, 5000).unref();
}

/** No isolation: agents run on the host, as pstack always did. */
export class PlainSandbox implements Sandbox {
	readonly mode = "plain";

	constructor(private readonly deps: Pick<OrchestratorDeps, "runCommand" | "exec" | "createWorktree">) {}

	status(): string {
		return "not isolated";
	}

	runCommand(command: string, dir: string, timeoutMs: number): Promise<CommandResult> {
		return this.deps.runCommand(command, dir, timeoutMs);
	}

	git(args: string[], dir: string): Promise<ToolOutput> {
		return this.deps.exec("git", args, dir);
	}

	createWorktree(mainRoot: string, label: string, id: string, base?: string): Promise<Tree> {
		return this.deps.createWorktree(mainRoot, label, id, base);
	}

	/** Removes the worktree and its local branch; the branch is deleted even when the worktree was not removed. */
	async removeWorktree(mainRoot: string, tree: Tree): Promise<string | undefined> {
		const lines: string[] = [];
		const removed = await this.deps.exec("git", ["worktree", "remove", "--force", tree.dir], mainRoot);
		if (removed.error) lines.push(`Could not remove worktree ${tree.dir}: ${failure(removed)}`);
		const deleted = await this.deps.exec("git", ["branch", "-D", tree.branch], mainRoot);
		if (deleted.error) lines.push(`Could not delete local branch ${tree.branch}: ${failure(deleted)}`);
		return lines.length > 0 ? lines.join("\n") : undefined;
	}

	// The branch lives in the host repo already.
	async exportBranch(): Promise<void> {}

	async launchPi(_runId: string, files: Record<string, string>, cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch> {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pstack-"));
		const paths: Record<string, string> = {};
		for (const [name, content] of Object.entries(files)) {
			paths[name] = path.join(tmp, name);
			fs.writeFileSync(paths[name], content, { encoding: "utf8", mode: 0o600 });
		}
		const cleanup = () => {
			try {
				fs.rmSync(tmp, { recursive: true, force: true });
			} catch {
				// A temp folder left behind is harmless.
			}
		};
		return { ...piInvocation(args(paths)), cwd, env, cleanup };
	}

	async stopRun(_runId: string, pid: number | undefined, exited?: () => boolean): Promise<void> {
		killLocal(pid, exited);
	}

	// The epic folder is on the host already.
	async syncEpic(): Promise<void> {}

	toSandboxPath(hostPath: string): string {
		return hostPath;
	}
}
