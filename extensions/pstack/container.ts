// Container isolation: one hardened container per Pi session, and every agent-facing command is an `exec` into it.
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { type Engine, type ExecLike, defaultExec } from "./engine.ts";
import { type CommandResult, MAX_OUTPUT, type ToolOutput } from "./mechanics.ts";
import { probeStatus } from "./probe.ts";
import type { PiLaunch, Sandbox, Tree } from "./sandbox.ts";

export interface ContainerConfig {
	engine: Engine;
	enginePath: string;
	image: string;
	/** pstack-<repo-hash>-<pid> */
	name: string;
	repoHash: string;
	mainRoot: string;
	outbox: string;
	/** /roles/user, and the lessons file's folder when outside mainRoot. */
	readOnly: { host: string; sandbox: string }[];
	/** ANTHROPIC_API_KEY / OPENAI_API_KEY */
	keys: Record<string, string>;
	/** orchestratorAllowTools, for status(). */
	outside: string[];
}

const RUN_AGENT = "/opt/pstack/sandbox/run-agent.sh";
const STOP_AGENT = "/opt/pstack/sandbox/stop-agent.sh";
const KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
const ENGINE_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 120_000;
// stop-agent.sh waits up to 5 s between TERM and KILL.
const STOP_TIMEOUT_MS = 20_000;
// An engine restart removes the container, so a start is trusted this long and then checked again.
const RECHECK_MS = 10_000;

export function repoHash(mainRoot: string): string {
	return createHash("sha256").update(realpathSync(mainRoot)).digest("hex").slice(0, 12);
}

// --mount is a CSV list, and podman's quoting is uncertain, so a comma or quote cannot be passed through safely.
function bind(src: string, dst: string, readonly: boolean): string {
	for (const p of [src, dst]) {
		if (/[,"]/.test(p)) throw new Error(`${p} contains a comma or quote, which a container mount can't carry`);
	}
	return `type=bind,src=${src},dst=${dst}${readonly ? ",readonly" : ""}`;
}

// Both go on the engine's command line as values, so they must not read as a flag or carry a separator.
function checkName(value: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(value)) throw new Error(`${value} is not a valid image or container name`);
	return value;
}

export function runArgs(c: ContainerConfig): string[] {
	checkName(c.image);
	checkName(c.name);
	return [
		"run", "-d", "--name", c.name,
		"--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent",
		"--mount", "type=volume,src=pstack-cache,dst=/cache",
		"--mount", `type=volume,src=pstack-repo-${c.repoHash},dst=/work`,
		"--mount", bind(c.mainRoot, "/src", true),
		"--mount", bind(c.outbox, "/outbox", false),
		...c.readOnly.flatMap((r) => ["--mount", bind(r.host, r.sandbox, true)]),
		"-e", "HOME=/home/agent", "-e", "npm_config_cache=/cache/npm", "-e", "PSTACK_IN_SANDBOX=1",
		c.image, "sleep", "infinity",
	];
}

/** Names only: the engine client copies each value from its own environment, so no value shows in the host's process list. */
export function execArgs(c: ContainerConfig, o: { dir: string; env: Record<string, string>; interactive: boolean }, command: string[]): string[] {
	checkName(c.name);
	return ["exec", ...(o.interactive ? ["-i"] : []), "-w", o.dir, ...Object.keys(o.env).flatMap((name) => ["-e", name]), c.name, ...command];
}

/** The whole environment an agent gets: PSTACK_ names, PSTACK_IN_SANDBOX=1 and the model keys. Nothing else from the host. */
export function sandboxEnv(env: NodeJS.ProcessEnv, keys: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (name.startsWith("PSTACK_") && value !== undefined) out[name] = value;
	out.PSTACK_IN_SANDBOX = "1";
	for (const name of KEY_NAMES) if (keys[name]) out[name] = keys[name];
	return out;
}

const notYet = () => new Error("not implemented yet");

// `inside` relative to `root` as a sandbox path under `mount`, or undefined when it is not inside.
function under(root: string, mount: string, inside: string): string | undefined {
	const rel = path.relative(root, inside);
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
	return rel ? path.posix.join(mount, ...rel.split(path.sep)) : mount;
}

export class ContainerSandbox implements Sandbox {
	readonly mode = "container";
	private starting: Promise<void> | undefined;
	private startedAt: number | undefined;

	constructor(
		private readonly c: ContainerConfig,
		private readonly run: ExecLike = defaultExec,
		private readonly now: () => number = Date.now,
	) {}

	status(): string {
		return probeStatus(this.c.engine, [], this.c.outside);
	}

	/** Starts the session's container unless it is running, checked at most every 10 s. Concurrent callers share one check. */
	ensureStarted(): Promise<void> {
		if (this.startedAt !== undefined && this.now() - this.startedAt < RECHECK_MS) return Promise.resolve();
		this.starting ??= this.start()
			.then(() => {
				this.startedAt = this.now();
			})
			.finally(() => {
				this.starting = undefined;
			});
		return this.starting;
	}

	private async start(): Promise<void> {
		const { enginePath, name } = this.c;
		// Built first, so a bad name or image fails before any engine call.
		const args = runArgs(this.c);
		const inspect = await this.run(enginePath, ["container", "inspect", "-f", "{{.State.Running}}", name], ENGINE_TIMEOUT_MS);
		if (inspect.code === 0 && inspect.stdout.trim() === "true") return;
		// A stopped container with this name would make `run` fail on the name.
		if (inspect.code === 0) await this.run(enginePath, ["rm", "-f", name], ENGINE_TIMEOUT_MS);
		const started = await this.run(enginePath, args, START_TIMEOUT_MS);
		if (started.code !== 0) throw new Error(`Could not start container ${name}: ${`${started.stderr ?? ""}${started.stdout}`.trim()}`);
	}

	/** Removes the container; its volumes stay. */
	async shutdown(): Promise<void> {
		this.startedAt = undefined;
		const removed = await this.run(this.c.enginePath, ["rm", "-f", checkName(this.c.name)], ENGINE_TIMEOUT_MS);
		const output = `${removed.stderr ?? ""}${removed.stdout}`.trim();
		if (removed.code !== 0 && !/no such container/i.test(output)) throw new Error(`Could not remove container ${this.c.name}: ${output}`);
	}

	/** Never rejects, as the host's runCommand: a container that cannot start is a failed command with the reason. */
	async runCommand(command: string, dir: string, timeoutMs: number): Promise<CommandResult> {
		try {
			await this.ensureStarted();
		} catch (error) {
			return { code: null, output: (error as Error).message, timedOut: false };
		}
		// A fresh id per call names the process group run-agent.sh records, so a timeout can stop all of it.
		const runId = `cmd-${randomBytes(8).toString("hex")}`;
		const env = sandboxEnv(process.env, this.c.keys);
		const out = await this.run(this.c.enginePath, execArgs(this.c, { dir, env, interactive: false }, [RUN_AGENT, runId, "bash", "-c", command]), timeoutMs, { env });
		// Killing the engine client leaves the command running in the container.
		if (out.timedOut || out.code === null) await this.run(this.c.enginePath, ["exec", this.c.name, STOP_AGENT, runId], STOP_TIMEOUT_MS);
		const timedOut = out.timedOut === true;
		return { code: timedOut ? null : out.code, output: `${out.stdout}${out.stderr ?? ""}`.slice(-MAX_OUTPUT), timedOut };
	}

	async git(args: string[], dir: string): Promise<ToolOutput> {
		try {
			await this.ensureStarted();
		} catch (error) {
			return { stdout: "", stderr: "", error: error as Error };
		}
		const out = await this.run(this.c.enginePath, execArgs(this.c, { dir, env: {}, interactive: false }, ["git", "-c", "safe.directory=*", ...args]), GIT_TIMEOUT_MS);
		const result: ToolOutput = { stdout: out.stdout, stderr: out.stderr ?? "" };
		if (out.code !== 0) result.error = new Error(`git ${args.join(" ")} failed in the container (exit ${out.code ?? "none"})`);
		return result;
	}

	async createWorktree(): Promise<Tree> {
		throw notYet();
	}

	async removeWorktree(): Promise<string | undefined> {
		throw notYet();
	}

	async exportBranch(): Promise<void> {
		throw notYet();
	}

	launchPi(): PiLaunch {
		throw notYet();
	}

	stopRun(): void {
		throw notYet();
	}

	async syncEpic(): Promise<void> {
		throw notYet();
	}

	toSandboxPath(hostPath: string): string {
		const found = under(this.c.mainRoot, "/src", hostPath) ?? this.c.readOnly.map((r) => under(r.host, r.sandbox, hostPath)).find((p) => p !== undefined);
		if (found === undefined) throw new Error(`${hostPath} is outside the sandbox`);
		return found;
	}
}
