// Which sandbox a session's agents run in, and whether an epic can run in it now: a probed container when an engine
// answers, else the host.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ContainerConfig, ContainerSandbox, execArgs, PROVIDER_KEYS, repoHash, sandboxEnv } from "./container.ts";
import type { OrchestratorDeps } from "./effects.ts";
import { defaultExec, type ExecLike, type Mention, readIsolation, resolveEngine } from "./engine.ts";
import { buildContext, ensureImage, piVersion } from "./image.ts";
import type { CommandResult, ToolOutput } from "./mechanics.ts";
import { canaryPathEnv, parseProbe, probeStatus, writeCanary } from "./probe.ts";
import { pathUnder, type PiLaunch, PlainSandbox, type Sandbox, type SandboxMode, type Tree } from "./sandbox.ts";
import { lessonsFile } from "./store.ts";
import type { WorkflowConfig } from "./workflow.ts";

export interface Chosen {
	sandbox: Sandbox;
	status: string;
	/** Packages in ~/.pi/agent/settings.json the agent image leaves out. */
	skipped?: string[];
	/** The whole failure when the status names only its first line, such as a build's output. */
	detail?: string;
}

/** The session's status while chooseSandbox runs. */
export const CHECKING = "checking isolation...";
const PROBE = "/opt/pstack/sandbox/probe.mjs";
// The probe walks the mounts for credential files, up to 200,000 of them.
const PROBE_TIMEOUT_MS = 300_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

/** The sources in settings.json `packages`: a string, or an object's `source`. */
function settingsPackages(settingsDir: string): string[] {
	const packages = (readJson(join(settingsDir, "settings.json")) as { packages?: unknown } | undefined)?.packages;
	if (!Array.isArray(packages)) return [];
	return packages.flatMap((p) => (typeof p === "string" ? [p] : typeof p?.source === "string" ? [p.source] : []));
}

/** Shuts down a container sandbox; never rejects, since a container already gone is the goal. */
export async function shutdownSandbox(sandbox: Sandbox): Promise<void> {
	if (!(sandbox instanceof ContainerSandbox)) return;
	try {
		await sandbox.shutdown();
	} catch {
		// The engine is gone, and the container with it.
	}
}

/** resolveEngine, ensureImage, ensureStarted, writeCanary, probe. Any failure or probe hit gives PlainSandbox with the reason as status. */
export async function chooseSandbox(o: { home: string; mainRoot: string; pkgDir: string; config: WorkflowConfig; deps: OrchestratorDeps; run?: ExecLike }): Promise<Chosen> {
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
		const settingsDir = join(o.home, ".pi", "agent");
		const base = o.config.isolation.image;
		const context = buildContext(o.home, { piVersion: piVersion(), packages: settingsPackages(settingsDir), pkgDir: o.pkgDir, settingsDir, base });
		skipped = context.skipped;
		await ensureImage(engine, enginePath, context, base, o.run);

		const hash = repoHash(o.mainRoot);
		const name = `pstack-${hash}-${process.pid}`;
		const readOnly = [{ host: userAgents, sandbox: "/roles/user" }];
		const lessons = dirname(lessonsFile(o.mainRoot));
		if (pathUnder(o.mainRoot, "/src", lessons) === undefined) readOnly.push({ host: lessons, sandbox: "/lessons" });
		// Both engines refuse a bind mount whose source is missing.
		for (const mount of readOnly) mkdirSync(mount.host, { recursive: true });
		const config: ContainerConfig = {
			engine,
			enginePath,
			image: context.tag,
			name,
			repoHash: hash,
			mainRoot: o.mainRoot,
			outbox: join(pstackDir, "outbox", name),
			briefs: join(pstackDir, "briefs", name),
			readOnly,
			keys: apiKeys(o.home),
			outside: o.config.orchestratorAllowTools,
		};
		const run = o.run ?? defaultExec;
		sandbox = new ContainerSandbox(config, run, o.deps.now, o.home, o.deps.exec);
		await sandbox.ensureStarted();

		// Now, while the container is fresh, and through the same exec, user and environment an agent gets.
		const env = sandboxEnv({ ...process.env, PSTACK_CANARY: writeCanary(o.home), PSTACK_CANARY_PATH: canaryPathEnv(o.home) }, config.keys);
		const out = await run(enginePath, execArgs(config, { dir: "/work", env, interactive: false }, ["node", PROBE]), PROBE_TIMEOUT_MS, { env });
		const found = out.timedOut || out.code === null ? ["the probe did not finish"] : out.code !== 0 ? [`the probe exited ${out.code}`] : parseProbe(out.stdout);
		const status = probeStatus(engine, found, config.outside);
		if (found.length === 0) return { sandbox, status, skipped };
		await shutdownSandbox(sandbox);
		return { sandbox: plain, status, skipped };
	} catch (error) {
		if (sandbox) await shutdownSandbox(sandbox);
		const text = errorText(error);
		return { sandbox: plain, status: `not isolated: ${text.split(/\r?\n/)[0].replace(/:\s*$/, "")}`, skipped, detail: text };
	}
}

/** Why this epic cannot run now, if it cannot. */
export function epicSandboxProblem(epicMode: SandboxMode, current: Chosen, requireIsolation: boolean): string | undefined {
	if (current.sandbox.mode === "container") return undefined;
	if (epicMode === "container") return `This epic runs in a container, and none is available now (${current.status}). It is paused until the engine answers; type /isolation to check again.`;
	if (requireIsolation) return `requireIsolation is on in workflow.json and agents are not isolated (${current.status}).`;
	return undefined;
}

/** A paused container epic's sandbox: every call fails with why, so its work never falls back to the host. */
export class PausedSandbox implements Sandbox {
	readonly mode = "container";

	constructor(private readonly why: string) {}

	status(): string {
		return this.why;
	}

	async runCommand(): Promise<CommandResult> {
		return { code: null, output: this.why, timedOut: false };
	}

	async git(): Promise<ToolOutput> {
		return { stdout: "", stderr: "", error: new Error(this.why) };
	}

	async createWorktree(): Promise<Tree> {
		throw new Error(this.why);
	}

	async removeWorktree(): Promise<string | undefined> {
		return this.why;
	}

	async exportBranch(): Promise<void> {
		throw new Error(this.why);
	}

	async launchPi(): Promise<PiLaunch> {
		throw new Error(this.why);
	}

	// A run keeps the sandbox it started in, and stops through that.
	async stopRun(): Promise<void> {}

	async seedEpic(): Promise<void> {
		throw new Error(this.why);
	}

	async syncEpic(): Promise<string[]> {
		throw new Error(this.why);
	}

	toSandboxPath(): string {
		throw new Error(this.why);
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
