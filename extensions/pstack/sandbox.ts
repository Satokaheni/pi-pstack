// Where agent-facing work runs: every command, git read, worktree and Pi run an agent touches goes through a Sandbox.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { OrchestratorDeps } from "./effects.ts";
import type { CommandResult, ToolOutput } from "./mechanics.ts";
import { hostSessionFile } from "./runs.ts";
import { epicDir } from "./store.ts";

export type SandboxMode = "plain" | "container";

/**
 * The sandbox cannot be used now: its engine stopped answering, or the epic is paused. Nothing ran, so no result, round
 * or failure is recorded for it.
 */
export class SandboxPaused extends Error {
	override name = "SandboxPaused";
}

/** By name, not class: a /reload loads this module again, and a core made before it throws the older class. */
export const isSandboxPaused = (error: unknown): error is SandboxPaused => error instanceof Error && error.name === "SandboxPaused";

export interface Tree {
	branch: string;
	dir: string;
}

/**
 * How finishInPlace's report starts when the run's work did not reach the host: it is still only in the volume. Anything
 * else it reports is final: applied, merged with conflict markers, nothing changed, or refused and kept in the host's repo.
 */
export const notBroughtBack = (runId: string): string => `Could not bring run ${runId}'s changes back`;

export interface PiLaunch {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	cleanup(): void;
}

/** Every method but status and stopRun throws SandboxPaused when the sandbox cannot be used. */
export interface Sandbox {
	readonly mode: SandboxMode;
	/** True once its engine stopped answering: every call throws SandboxPaused from then on. */
	readonly lost?: boolean;
	/** A container's own: the main checkout it mounts at /src, where its exported branches and in-place results go. */
	readonly mainRoot?: string;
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
	/** Puts the host's epic folder where agents read and write it: spec, plans, proof. Rejects with why. */
	seedEpic(mainRoot: string, slug: string): Promise<void>;
	/** Copies the epic folder's agent-written files to the host epic folder. Returns report lines for what was not copied; rejects with why. */
	syncEpic(mainRoot: string, slug: string): Promise<string[]>;
	/** The path an agent sees for a host path; the host path itself in plain mode. Throws for a path outside the mounts. */
	toSandboxPath(hostPath: string): string;
	/** A container's own: the checkout's state copied into a run tree of its own, for a run that edits in place. Returns its dir. */
	startInPlace?(mainRoot: string, cwd: string, id: string): Promise<string>;
	/**
	 * A container's own: that run's changes since `start` (default: its start, or its last applied finish) applied to the
	 * checkout as a patch the host makes from git trees. Returns report lines (see notBroughtBack). Two finishes of one run
	 * go one after the other.
	 */
	finishInPlace?(mainRoot: string, runId: string, start?: string): Promise<string[]>;
	/** A container's own: the commit that run's next finish diffs against. */
	startOf?(runId: string): string | undefined;
	/** A container's own: the host checkout that run's changes apply to. */
	checkoutOf?(runId: string): string | undefined;
	/** A container's own: takes back a run an earlier process started, from its recorded start and checkout. Throws with why. */
	adoptRun?(runId: string, start: string, checkout: string): void;
	/** A container's own: removes that run's tree, /work/runs/<runId>, from the volume. Rejects with why. */
	removeRun?(runId: string): Promise<void>;
	/** Where the run's Pi saves its session, as that Pi sees it. A path only: it makes nothing. */
	sessionFile(mainRoot: string, runId: string): string;
	sessionExists(mainRoot: string, runId: string): Promise<boolean>;
	/** Removes the run's session file, only that file. Nothing there is not an error. */
	removeSession(mainRoot: string, runId: string): Promise<void>;
	/** A container's own: why a run on `model` cannot start in it, for want of an API key. */
	keyProblem?(model?: string): string | undefined;
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const bunVirtual = script?.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? "");
	if (script && !bunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return { command: process.execPath, args };
	return { command: "pi", args };
}

/** `inside` relative to `root` as a sandbox path under `mount`, or undefined when it is not inside. */
export function pathUnder(root: string, mount: string, inside: string): string | undefined {
	const rel = path.relative(root, inside);
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
	return rel ? path.posix.join(mount, ...rel.split(path.sep)) : mount;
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
		const piArgs = args(paths);
		// The sessions folder is made when the first run that saves its session starts, private to the user.
		const session = piArgs.indexOf("--session");
		try {
			if (session >= 0) fs.mkdirSync(path.dirname(piArgs[session + 1]), { recursive: true, mode: 0o700 });
		} catch (error) {
			cleanup();
			throw error;
		}
		return { ...piInvocation(piArgs), cwd, env, cleanup };
	}

	async stopRun(_runId: string, pid: number | undefined, exited?: () => boolean): Promise<void> {
		killLocal(pid, exited);
	}

	// The epic folder is on the host already: agents only need its folders.
	async seedEpic(mainRoot: string, slug: string): Promise<void> {
		for (const dir of ["plans", "proof"]) fs.mkdirSync(path.join(epicDir(mainRoot, slug), dir), { recursive: true });
	}

	async syncEpic(): Promise<string[]> {
		return [];
	}

	toSandboxPath(hostPath: string): string {
		return hostPath;
	}

	sessionFile(mainRoot: string, runId: string): string {
		return hostSessionFile(mainRoot, runId);
	}

	async sessionExists(mainRoot: string, runId: string): Promise<boolean> {
		try {
			return fs.lstatSync(this.sessionFile(mainRoot, runId)).isFile();
		} catch {
			return false;
		}
	}

	/** lstat then unlink: a link is removed, not followed, and a folder is refused, never deleted recursively. */
	async removeSession(mainRoot: string, runId: string): Promise<void> {
		const file = this.sessionFile(mainRoot, runId);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (stat.isDirectory()) throw new Error(`${file} is not a file, so it was left alone`);
		fs.unlinkSync(file);
	}
}
