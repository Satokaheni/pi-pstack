// Container isolation: one hardened container per Pi session, and every agent-facing command is an `exec` into it.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { emptyGhConfigDir, USER_ENV, withoutCredentials } from "./credentials.ts";
import { type Engine, type ExecLike, defaultExec } from "./engine.ts";
import { type CommandResult, MAX_OUTPUT, type ToolOutput } from "./mechanics.ts";
import { probeStatus } from "./probe.ts";
import { killLocal, type PiLaunch, type Sandbox, type Tree } from "./sandbox.ts";

export interface ContainerConfig {
	engine: Engine;
	enginePath: string;
	image: string;
	/** pstack-<repo-hash>-<pid> */
	name: string;
	repoHash: string;
	mainRoot: string;
	/** Read-write for the container: the host only reads from it, never writes. */
	outbox: string;
	/** This container's own host folder of run briefs, mounted read-only at /briefs, so nothing can be planted in it. */
	briefs: string;
	/** /roles/user, and the lessons file's folder when outside mainRoot. */
	readOnly: { host: string; sandbox: string }[];
	/** ANTHROPIC_API_KEY / OPENAI_API_KEY */
	keys: Record<string, string>;
	/** orchestratorAllowTools, for status(). */
	outside: string[];
}

const RUN_AGENT = "/opt/pstack/sandbox/run-agent.sh";
const STOP_AGENT = "/opt/pstack/sandbox/stop-agent.sh";
const AGENT_DIR_SETUP = "/opt/pstack/sandbox/agent-dir.sh";
/** Pi's agent folder in the container: writable, unlike the image's /opt/pi-agent. agent-dir.sh makes it. */
const PI_AGENT_DIR = "/home/agent/pi-agent";
/** The environment name each provider's API key goes in by. */
const PROVIDER_KEYS: Record<string, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };
const KEY_NAMES = Object.values(PROVIDER_KEYS);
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
		"--mount", bind(c.briefs, "/briefs", true),
		...c.readOnly.flatMap((r) => ["--mount", bind(r.host, r.sandbox, true)]),
		"-e", "HOME=/home/agent", "-e", "npm_config_cache=/cache/npm", "-e", "PSTACK_IN_SANDBOX=1", "-e", `PI_CODING_AGENT_DIR=${PI_AGENT_DIR}`,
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
		/** The host home: Pi's settings.json and pstack's empty gh config folder. */
		private readonly home: string = homedir(),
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
		// Both engines refuse a bind mount whose source is missing, and the briefs folder is new for each container.
		mkdirSync(this.c.briefs, { recursive: true });
		mkdirSync(this.c.outbox, { recursive: true });
		const started = await this.run(enginePath, args, START_TIMEOUT_MS);
		if (started.code !== 0) throw new Error(`Could not start container ${name}: ${`${started.stderr ?? ""}${started.stdout}`.trim()}`);
		const setup = await this.run(enginePath, ["exec", name, AGENT_DIR_SETUP], ENGINE_TIMEOUT_MS);
		if (setup.code !== 0) {
			// A running container is trusted as set up, so one whose setup failed must not stay.
			await this.run(enginePath, ["rm", "-f", name], ENGINE_TIMEOUT_MS);
			throw new Error(`Could not set up Pi's agent folder in container ${name}: ${`${setup.stderr ?? ""}${setup.stdout}`.trim()}`);
		}
	}

	/** Removes the container and its briefs folder; its volumes and the outbox stay. */
	async shutdown(): Promise<void> {
		this.startedAt = undefined;
		const removed = await this.run(this.c.enginePath, ["rm", "-f", checkName(this.c.name)], ENGINE_TIMEOUT_MS);
		try {
			rmSync(this.c.briefs, { recursive: true, force: true });
		} catch {
			// Host-written briefs only, which the container cannot write: one left behind is harmless.
		}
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
		// Test and check commands are agent-written and call no model, so they get no API key.
		const env = sandboxEnv(process.env, {});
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

	/** Writes `files` to the run's briefs folder and runs Pi by exec, through run-agent.sh so stopRun can stop it. */
	async launchPi(runId: string, files: Record<string, string>, cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch> {
		await this.ensureStarted();
		// The id names a folder on the host and a file in the container.
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) throw new Error(`${runId} is not a valid run id`);
		const paths = Object.fromEntries(Object.keys(files).map((name) => [name, `/briefs/${runId}/${name}`]));
		const { piArgs, key } = this.modelAndKey(args(paths));
		const dir = this.sandboxDir(cwd);

		mkdirSync(this.c.briefs, { recursive: true });
		const runDir = path.join(this.c.briefs, runId);
		// The container cannot write here; still, a leftover folder goes (rmSync does not follow a final link) and nothing
		// is opened that already exists.
		rmSync(runDir, { recursive: true, force: true });
		mkdirSync(runDir);
		// Readable by the container's uid 1000, which need not be the host user. A brief holds no credential.
		for (const [name, content] of Object.entries(files)) writeFileSync(path.join(runDir, name), content, { encoding: "utf8", mode: 0o644, flag: "wx" });
		const cleanup = () => {
			try {
				rmSync(runDir, { recursive: true, force: true });
			} catch {
				// A run folder left behind is harmless.
			}
		};
		const inner = sandboxEnv(env, key);
		return {
			command: this.c.enginePath,
			args: execArgs(this.c, { dir, env: inner, interactive: true }, [RUN_AGENT, runId, "pi", ...piArgs]),
			cwd: this.c.mainRoot,
			// The engine client is a host process and needs the host env; it copies each -e name's value from it.
			env: { ...withoutCredentials(USER_ENV, emptyGhConfigDir(this.home)), ...inner },
			cleanup,
		};
	}

	// A host path maps into the sandbox first, so a POSIX checkout under /src or /work still maps; else a sandbox path passes.
	private sandboxDir(cwd: string): string {
		try {
			return this.toSandboxPath(cwd);
		} catch (error) {
			if (/^\/(work|src)(\/|$)/.test(cwd)) return cwd;
			throw error;
		}
	}

	/**
	 * Pi's arguments, with the host's default model when the run names none, and the one API key the run's provider needs.
	 * Throws without one: Pi inside gets no auth.json from the host, so only an API key can reach it.
	 */
	private modelAndKey(piArgs: string[]): { piArgs: string[]; key: Record<string, string> } {
		const at = piArgs.indexOf("--model");
		const settings = this.piSettings();
		let model = at >= 0 ? piArgs[at + 1] : undefined;
		if (model === undefined && settings.defaultProvider && settings.defaultModel) {
			model = `${settings.defaultProvider}/${settings.defaultModel}`;
			piArgs = ["--model", model, ...piArgs];
		}
		const provider = model?.includes("/") ? model.slice(0, model.indexOf("/")) : settings.defaultProvider;
		if (!provider) throw new Error("the run names no model and ~/.pi/agent/settings.json has no defaultProvider, so pstack can't tell which API key to pass into the container");
		const name = Object.hasOwn(PROVIDER_KEYS, provider) ? PROVIDER_KEYS[provider] : undefined;
		if (!name || !this.c.keys[name]) throw new Error(`${provider} has no API key in ~/.pi/agent/auth.json (an OAuth login cannot be passed into the container)`);
		return { piArgs, key: { [name]: this.c.keys[name] } };
	}

	private piSettings(): { defaultProvider?: string; defaultModel?: string } {
		const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
		try {
			const settings = JSON.parse(readFileSync(path.join(this.home, ".pi", "agent", "settings.json"), "utf8"));
			return { defaultProvider: text(settings?.defaultProvider), defaultModel: text(settings?.defaultModel) };
		} catch {
			return {};
		}
	}

	/** Stops the run inside the container, then the local engine client. Never rejects: either may be gone already. */
	async stopRun(runId: string, pid: number | undefined, exited?: () => boolean): Promise<void> {
		try {
			await this.run(this.c.enginePath, ["exec", this.c.name, STOP_AGENT, runId], STOP_TIMEOUT_MS);
		} catch {
			// The engine is gone, and the run's processes with it.
		}
		killLocal(pid, exited);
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
