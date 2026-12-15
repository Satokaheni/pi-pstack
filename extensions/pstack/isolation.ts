// Which sandbox a session's agents run in, and whether an epic can run in it now: a probed container when an engine
// answers, else the host.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type ContainerConfig, ContainerSandbox, execArgs, imageDirs, PROVIDER_KEYS, repoHash, sandboxEnv } from "./container.ts";
import type { OrchestratorDeps } from "./effects.ts";
import { defaultExec, type Engine, type ExecLike, type Mention, readIsolation, resolveEngine } from "./engine.ts";
import { buildContext, ensureImage, type ImageInputs, imageTag, piVersion } from "./image.ts";
import type { CommandResult, ToolOutput } from "./mechanics.ts";
import { canaryPathEnv, parseProbe, probeStatus, writeCanary } from "./probe.ts";
import { type PiLaunch, PlainSandbox, type Sandbox, type SandboxMode, SandboxPaused, type Tree } from "./sandbox.ts";
import { REFUSED_WHEN_ISOLATED } from "./orchestrator-mode.ts";
import type { WorkflowConfig } from "./workflow.ts";

export interface Chosen {
	sandbox: Sandbox;
	status: string;
	/** The engine of a chosen container: a container epic's work is in that engine's volume. */
	engine?: Engine;
	/** Packages in ~/.pi/agent/settings.json the agent image leaves out. */
	skipped?: string[];
	/** The whole failure when the status names only its first line, such as a build's output. */
	detail?: string;
}

/** The session's status while chooseSandbox runs. */
export const CHECKING = "checking isolation...";
/** The status once the chosen container's engine stops answering. */
export const NO_ENGINE = "not isolated: no container engine answered";
const PROBE = "/opt/pstack/sandbox/probe.mjs";
// The probe walks the mounts for credential files, up to 200,000 of them.
const PROBE_TIMEOUT_MS = 300_000;
const REAP_TIMEOUT_MS = 30_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A failure's status: its first line, so a build log or a stack stays out of the dashboard. */
export const notIsolated = (error: unknown): string => `not isolated: ${errorText(error).trim().split(/\r?\n/)[0].replace(/:\s*$/, "")}`;

function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** API keys from ~/.pi/agent/auth.json entries of type api_key, by the environment name they go in by. An OAuth login cannot go in. */
function apiKeys(home: string): Record<string, string> {
	const auth = readJson(join(home, ".pi", "agent", "auth.json")) as Record<string, { type?: unknown; key?: unknown } | undefined> | undefined;
	const keys: Record<string, string> = {};
	for (const [provider, name] of Object.entries(PROVIDER_KEYS)) {
		const entry = auth?.[provider];
		if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key) keys[name] = entry.key;
	}
	return keys;
}

/**
 * The host's own engine addresses over TCP, from DOCKER_HOST and CONTAINER_HOST, for the probe to try from inside:
 * space-separated tcp:// values, or undefined when neither is one.
 */
export function engineTcp(env: NodeJS.ProcessEnv): string | undefined {
	const tcp = [env.DOCKER_HOST, env.CONTAINER_HOST].filter((value): value is string => typeof value === "string" && /^tcp:\/\/\S+$/i.test(value));
	return tcp.length > 0 ? tcp.join(" ") : undefined;
}

/** The sources in settings.json `packages`: a string, or an object's `source`. */
function settingsPackages(settingsDir: string): string[] {
	const packages = (readJson(join(settingsDir, "settings.json")) as { packages?: unknown } | undefined)?.packages;
	if (!Array.isArray(packages)) return [];
	return packages.flatMap((p) => (typeof p === "string" ? [p] : typeof p?.source === "string" ? [p.source] : []));
}

/** `sessionRoot` when it is a checkout other than the main one (a linked worktree), else undefined. */
function linkedWorktree(mainRoot: string, sessionRoot: string | undefined): string | undefined {
	if (sessionRoot === undefined) return undefined;
	const real = (dir: string) => {
		try {
			return realpathSync(dir);
		} catch {
			return dir;
		}
	};
	return real(sessionRoot) === real(mainRoot) ? undefined : sessionRoot;
}

/** Shuts down a container sandbox; never rejects, since a container already gone is the goal. */
export async function shutdownSandbox(sandbox: Sandbox): Promise<void> {
	// By shape, not class: a core made before a /reload holds the older module's ContainerSandbox.
	const shutdown = (sandbox as { shutdown?: unknown }).shutdown;
	if (sandbox.mode !== "container" || typeof shutdown !== "function") return;
	try {
		await shutdown.call(sandbox);
	} catch {
		// The engine is gone, and the container with it.
	}
}

/** True while `pid` is a live process: kill(pid, 0) fails with ESRCH only once it is gone (EPERM means someone else's). */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Removes the containers of this repo's sessions whose Pi is gone (a crash, a reboot): `rm -f` each, and its host outbox and
 * briefs folders. Never a volume, a worktree or a branch: the repo volume keeps cut-off runs' work, to be picked up again.
 * This process's containers and a live pid's are never touched: an older core may still use one after a /reload, and one
 * a crashed predecessor with our pid left goes at the next session. Never throws: a failure is logged and the next
 * container is tried.
 */
export async function reapDeadContainers(o: {
	enginePath: string;
	home: string;
	mainRoot: string;
	run: ExecLike;
	alive?: (pid: number) => boolean;
	log?: (line: string) => void;
	removeDir?: (dir: string) => void;
}): Promise<string[]> {
	const log = o.log ?? (() => {});
	const alive = o.alive ?? pidAlive;
	const removeDir = o.removeDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
	const removed: string[] = [];
	try {
		const prefix = `pstack-${repoHash(o.mainRoot)}-`;
		const pstackDir = join(o.home, ".pi", "agent", "pstack");
		const listed = await o.run(o.enginePath, ["ps", "-a", "--filter", `name=^${prefix}`, "--format", "{{.Names}}"], REAP_TIMEOUT_MS);
		if (listed.code !== 0) {
			log(`pstack could not list old containers: ${`${listed.stderr ?? ""}${listed.stdout}`.trim() || `exit ${listed.code}`}`);
			return removed;
		}
		for (const name of listed.stdout.split(/\r?\n/).map((line) => line.trim())) {
			// pstack-<hash>-<pid>-<generation>-<random>, or the older -<pid> and -<pid>-<generation>; the filter is a regex,
			// so the prefix is checked again.
			const pid = name.startsWith(prefix) ? /^(\d+)(?:-\d+(?:-[0-9a-f]{8})?)?$/.exec(name.slice(prefix.length))?.[1] : undefined;
			if (!pid || Number(pid) === process.pid || alive(Number(pid))) continue;
			const rm = await o.run(o.enginePath, ["rm", "-f", name], REAP_TIMEOUT_MS);
			const output = `${rm.stderr ?? ""}${rm.stdout}`.trim();
			if (rm.code !== 0 && !/no such container/i.test(output)) {
				log(`pstack could not remove the old container ${name}: ${output || `exit ${rm.code}`}`);
				continue;
			}
			removed.push(name);
			for (const dir of [join(pstackDir, "outbox", name), join(pstackDir, "briefs", name)]) {
				try {
					removeDir(dir);
				} catch (error) {
					log(`pstack could not remove ${dir}: ${errorText(error)}`);
				}
			}
		}
	} catch (error) {
		log(`pstack could not clear old containers: ${errorText(error)}`);
	}
	return removed;
}

/** What the agent image is built from: Pi's version, the packages in Pi's settings.json, pi-pstack and the base. */
function imageInputs(home: string, pkgDir: string, base: string | undefined): ImageInputs {
	const settingsDir = join(home, ".pi", "agent");
	return { piVersion: piVersion(), packages: settingsPackages(settingsDir), pkgDir, settingsDir, base };
}

/** The agent image tag chooseSandbox would build now, from the files as they are; nothing is written. */
export function agentImageTag(home: string, pkgDir: string, base: string | undefined): string {
	return imageTag(imageInputs(home, pkgDir, base));
}

/** Where the user's own skill folders are mounted; agent-dir.sh links Pi's skill folders to these. */
export const USER_SKILLS = "/opt/pstack/user-skills";

/**
 * The user's skill folders, read-only, each only when it exists: `~/.pi/agent/skills` and `~/.agents/skills`, the two
 * user folders Pi 1.10 scans. Package skills are not here: they come from the image, fresh after a restart.
 */
export function userSkillMounts(home: string): { host: string; sandbox: string }[] {
	return [
		{ host: join(home, ".pi", "agent", "skills"), sandbox: `${USER_SKILLS}/pi-agent` },
		{ host: join(home, ".agents", "skills"), sandbox: `${USER_SKILLS}/agents` },
	].filter((m) => existsSync(m.host) && statSync(m.host).isDirectory());
}

/**
 * resolveEngine, ensureImage, ensureStarted, writeCanary, probe. Any failure or probe hit gives PlainSandbox with the reason as status.
 * `generation` counts the choices of a session, so each gets a fresh container that no run has used.
 */
export async function chooseSandbox(o: {
	home: string;
	mainRoot: string;
	/** The session's checkout (git's toplevel for its cwd): a linked worktree's is mounted at /session too. */
	sessionRoot?: string;
	pkgDir: string;
	config: WorkflowConfig;
	deps: OrchestratorDeps;
	run?: ExecLike;
	generation?: number;
	/** For reapDeadContainers. */
	alive?: (pid: number) => boolean;
	log?: (line: string) => void;
}): Promise<Chosen> {
	const plain = new PlainSandbox(o.deps);
	const pstackDir = join(o.home, ".pi", "agent", "pstack");
	const userAgents = join(pstackDir, "agents");
	let sandbox: ContainerSandbox | undefined;
	let skipped: string[] | undefined;
	try {
		const record = await resolveEngine({ home: o.home, repoRoot: o.mainRoot, pkgDir: o.pkgDir, userAgentsDir: userAgents, run: o.run, now: o.deps.now });
		const engine = record.engine;
		if (!engine) return { sandbox: plain, status: probeStatus(undefined, [], []) };
		const enginePath = record.enginePath ?? engine;
		// Before the session's first container: the ones crashed sessions left would otherwise stay forever.
		if ((o.generation ?? 1) === 1) await reapDeadContainers({ enginePath, home: o.home, mainRoot: o.mainRoot, run: o.run ?? defaultExec, alive: o.alive, log: o.log });
		const settingsDir = join(o.home, ".pi", "agent");
		const base = o.config.isolation.image;
		const context = buildContext(o.home, imageInputs(o.home, o.pkgDir, base));
		skipped = context.skipped;
		await ensureImage(engine, enginePath, context, base, o.run);

		const hash = repoHash(o.mainRoot);
		// The random part: a /reload's new core, or a crashed session whose pid came back, must never adopt a used container.
		const name = `pstack-${hash}-${process.pid}-${o.generation ?? 1}-${randomBytes(4).toString("hex")}`;
		const readOnly = [{ host: userAgents, sandbox: "/roles/user" }, ...userSkillMounts(o.home)];
		// Both engines refuse a bind mount whose source is missing.
		mkdirSync(userAgents, { recursive: true });
		const config: ContainerConfig = {
			engine,
			enginePath,
			image: context.tag,
			name,
			repoHash: hash,
			mainRoot: o.mainRoot,
			session: linkedWorktree(o.mainRoot, o.sessionRoot),
			outbox: join(pstackDir, "outbox", name),
			briefs: join(pstackDir, "briefs", name),
			readOnly,
			inImage: imageDirs(o.pkgDir, settingsDir),
			keys: apiKeys(o.home),
			// The status names allowed tools that run on the host; those refused in an isolated session do not run at all.
			outside: o.config.orchestratorAllowTools.filter((tool) => !REFUSED_WHEN_ISOLATED.has(tool)),
		};
		const run = o.run ?? defaultExec;
		sandbox = new ContainerSandbox(config, run, o.deps.now, o.home, o.deps.exec);
		await sandbox.ensureStarted();

		// Now, while the container is fresh, and through the same exec, user and environment an agent gets.
		// PSTACK_ENGINE_TCP is pstack's own: a host value by that name is replaced, or dropped when the host has no tcp:// engine.
		const env = sandboxEnv({ ...process.env, PSTACK_CANARY: writeCanary(o.home), PSTACK_CANARY_PATH: canaryPathEnv(o.home), PSTACK_ENGINE_TCP: engineTcp(process.env) }, config.keys);
		const out = await run(enginePath, execArgs(config, { dir: "/work", env, interactive: false }, ["node", PROBE]), PROBE_TIMEOUT_MS, { env });
		const found = out.timedOut || out.code === null ? ["the probe did not finish"] : out.code !== 0 ? [`the probe exited ${out.code}`] : parseProbe(out.stdout);
		const status = probeStatus(engine, found, config.outside);
		if (found.length === 0) return { sandbox, status, engine, skipped };
		await shutdownSandbox(sandbox);
		return { sandbox: plain, status, skipped };
	} catch (error) {
		if (sandbox) await shutdownSandbox(sandbox);
		return { sandbox: plain, status: notIsolated(error), skipped, detail: errorText(error) };
	}
}

const paused = (status: string): string => `This epic runs in a container, and none is available now (${status}). It is paused until the engine answers; type /isolation to check again.`;

/**
 * Why this epic cannot run now, if it cannot. A container epic needs a container of the engine whose volume holds its
 * work; a plain epic cannot run at all under requireIsolation.
 */
export function epicSandboxProblem(epicMode: SandboxMode, current: Chosen, requireIsolation: boolean, epicEngine?: Engine): string | undefined {
	if (epicMode === "plain") {
		return requireIsolation ? "requireIsolation is on in workflow.json and this epic started without isolation; start a new epic to run it in a container." : undefined;
	}
	if (current.sandbox.mode !== "container") return paused(current.status);
	if (epicEngine && current.engine && epicEngine !== current.engine) return paused(`not isolated: this epic's work is in ${epicEngine}'s volume`);
	return undefined;
}

/** Why the session's own agents (a new epic, the rubber duck, the task tool) cannot run now, if they cannot. */
export function sessionSandboxProblem(current: Chosen, requireIsolation: boolean): string | undefined {
	if (!requireIsolation || current.sandbox.mode === "container") return undefined;
	return `requireIsolation is on in workflow.json and agents are not isolated (${current.status}).`;
}

/** A paused container epic's sandbox: every call throws SandboxPaused, so its work never falls back to the host. */
export class PausedSandbox implements Sandbox {
	readonly mode = "container";
	readonly lost = true;

	constructor(private readonly why: string) {}

	status(): string {
		return this.why;
	}

	async runCommand(): Promise<CommandResult> {
		throw new SandboxPaused(this.why);
	}

	async git(): Promise<ToolOutput> {
		throw new SandboxPaused(this.why);
	}

	async createWorktree(): Promise<Tree> {
		throw new SandboxPaused(this.why);
	}

	async removeWorktree(): Promise<string | undefined> {
		throw new SandboxPaused(this.why);
	}

	async exportBranch(): Promise<void> {
		throw new SandboxPaused(this.why);
	}

	async launchPi(): Promise<PiLaunch> {
		throw new SandboxPaused(this.why);
	}

	// A run keeps the sandbox it started in, and stops through that.
	async stopRun(): Promise<void> {}

	async seedEpic(): Promise<void> {
		throw new SandboxPaused(this.why);
	}

	async syncEpic(): Promise<string[]> {
		throw new SandboxPaused(this.why);
	}

	toSandboxPath(): string {
		throw new SandboxPaused(this.why);
	}

	sessionFile(): string {
		throw new SandboxPaused(this.why);
	}

	async sessionExists(): Promise<boolean> {
		throw new SandboxPaused(this.why);
	}

	async removeSession(): Promise<void> {
		throw new SandboxPaused(this.why);
	}
}

/** What /isolation prints: the status, the engine and the lines that named it, skipped packages, and role files that name the other engine. */
export function isolationReport(home: string, chosen: Chosen): string {
	const lines = [chosen.status];
	if (chosen.detail) lines.push(chosen.detail);
	const record = readIsolation(home);
	const engine = record?.engine;
	const at = (m: Mention) => `${m.file}:${m.line}`;
	if (!record || !engine) lines.push("Engine: none answered.");
	else {
		const named = record.mentions.filter((m) => m.engine === engine).map(at);
		const how = [record.enginePath, record.version].filter(Boolean).join(" ");
		lines.push(`Engine: ${engine}${how ? ` (${how})` : ""}, ${named.length > 0 ? `named in ${named.join(", ")}` : "found on PATH; no harness file names it"}.`);
	}
	if (chosen.skipped && chosen.skipped.length > 0) lines.push(`Packages left out of the agent image (only npm: packages go in): ${chosen.skipped.join(", ")}.`);
	const others = record && engine && chosen.sandbox.mode === "container" ? record.mentions.filter((m) => m.role && m.engine !== engine) : [];
	if (others.length > 0) lines.push(`Your role files use ${others[0].engine} (${others.map(at).join(", ")}); agents will use ${engine}.`);
	return lines.join("\n");
}
