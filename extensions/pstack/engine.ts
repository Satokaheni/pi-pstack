import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Engine = "docker" | "podman";
export interface HarnessFile {
	path: string;
	role: boolean;
	project: boolean;
}
export interface Mention {
	engine: Engine;
	file: string;
	line: number;
	role: boolean;
	project: boolean;
}
export interface IsolationRecord {
	engine?: Engine;
	enginePath?: string;
	version?: string;
	mentions: Mention[];
	at: number;
}
/** `opts.env` is merged over the host environment. */
export type ExecLike = (
	file: string,
	args: string[],
	timeoutMs: number,
	opts?: { env?: Record<string, string> },
) => Promise<{ code: number | null; stdout: string; stderr?: string; timedOut?: boolean }>;

interface Roots {
	home: string;
	repoRoot: string;
	pkgDir: string;
	userAgentsDir: string;
}

const ENGINES: Engine[] = ["docker", "podman"];
const INFO_TIMEOUT_MS = 10_000;
const MENTION = /(?:^|[\s`$(;|&])(?:rtk\s+)?(docker|podman)(?=\s+[a-z])/gm;

/** Each stream keeps its last 16 MiB: a long output is cut, never a reason to kill the program. */
export const MAX_EXEC_OUTPUT = 16 * 1024 * 1024;

// Never rejects: a missing program or a timeout is just "did not answer".
export const defaultExec: ExecLike = (file, args, timeoutMs, opts) =>
	new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code: timedOut ? null : code, stdout: stdout.slice(-MAX_EXEC_OUTPUT), stderr: stderr.slice(-MAX_EXEC_OUTPUT), timedOut });
		};
		// Rolling: memory stays under twice the cap however much the program writes.
		const roll = (text: string) => (text.length > MAX_EXEC_OUTPUT * 2 ? text.slice(-MAX_EXEC_OUTPUT) : text);
		try {
			const env = opts?.env ? { ...process.env, ...opts.env } : undefined;
			const child = spawn(file, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout = roll(stdout + chunk)));
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = roll(stderr + chunk)));
			child.on("error", () => finish(null));
			child.on("close", (code) => finish(code));
			timer = setTimeout(() => {
				timedOut = true;
				child.kill();
				// A descendant can hold the pipes open after the kill; do not wait for close forever.
				setTimeout(() => finish(null), 2000).unref();
			}, timeoutMs);
		} catch {
			finish(null);
		}
	});

/** `opts.env` is merged over the host environment. stderr goes to `onStderr` when given, else to `onData`. */
export type StreamExecLike = (
	file: string,
	args: string[],
	opts: { env?: Record<string, string>; onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal },
) => Promise<{ code: number | null }>;

// Never rejects: a missing program, or a kill by the signal, is a null code. No shell, and stdin is closed.
export const streamExec: StreamExecLike = (file, args, opts) =>
	new Promise((resolve) => {
		let settled = false;
		let kill = () => {};
		const onAbort = () => kill();
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			opts.signal?.removeEventListener("abort", onAbort);
			resolve({ code });
		};
		try {
			const env = opts.env ? { ...process.env, ...opts.env } : undefined;
			const child = spawn(file, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
			kill = () => {
				child.kill();
				// A descendant can hold the pipes open after the kill; do not wait for close forever.
				setTimeout(() => finish(null), 2000).unref();
			};
			child.stdout.on("data", opts.onData);
			child.stderr.on("data", opts.onStderr ?? opts.onData);
			child.on("error", () => finish(null));
			child.on("close", (code) => finish(code));
			if (opts.signal?.aborted) kill();
			else opts.signal?.addEventListener("abort", onAbort, { once: true });
		} catch {
			finish(null);
		}
	});

function mdIn(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((n) => n.endsWith(".md"))
			.sort()
			.map((n) => join(dir, n));
	} catch {
		return [];
	}
}

export function harnessFiles(o: Roots): HarnessFile[] {
	const f = (path: string, role: boolean, project: boolean): HarnessFile => ({ path, role, project });
	const claude = join(o.home, ".claude");
	return [
		f(join(claude, "CLAUDE.md"), false, false),
		...mdIn(join(claude, "rules")).map((p) => f(p, false, false)),
		...mdIn(join(claude, "agents")).map((p) => f(p, false, false)),
		f(join(o.repoRoot, "CLAUDE.md"), false, true),
		f(join(o.repoRoot, "AGENTS.md"), false, true),
		...mdIn(join(o.repoRoot, ".claude", "agents")).map((p) => f(p, false, true)),
		...mdIn(join(o.pkgDir, "agents")).map((p) => f(p, true, false)),
		...mdIn(o.userAgentsDir).map((p) => f(p, true, false)),
		f(join(o.repoRoot, "workflow.json"), false, true),
		f(join(o.repoRoot, ".pi", "pstack", "workflow.json"), false, true),
	];
}

export function findMentions(files: (HarnessFile & { text: string })[]): Mention[] {
	const out: Mention[] = [];
	for (const file of files) {
		file.text.split(/\r?\n/).forEach((text, i) => {
			for (const m of text.matchAll(MENTION)) {
				out.push({ engine: m[1] as Engine, file: file.path, line: i + 1, role: file.role, project: file.project });
			}
		});
	}
	return out;
}

export function pickEngine(mentions: Mention[], answering: Engine[], onPath: Engine[]): Engine | undefined {
	if (answering.length === 0) return onPath[0];
	const count = (e: Engine, pred: (m: Mention) => boolean) => mentions.filter((m) => m.engine === e && pred(m)).length;
	// Role files first, then project files, then every mention; a full tie keeps the first answering.
	const score = (e: Engine) => [count(e, (m) => m.role), count(e, (m) => m.project), count(e, () => true)];
	return answering.reduce((best, e) => {
		const a = score(e);
		const b = score(best);
		for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? e : best;
		return best;
	});
}

export async function engineAnswers(engine: Engine, run: ExecLike = defaultExec): Promise<{ path: string; version: string } | undefined> {
	const info = engine === "docker" ? ["info", "--format", "{{.OSType}}"] : ["info", "--format", "{{.Host.OS}}"];
	const answer = await run(engine, info, INFO_TIMEOUT_MS);
	if (answer.code !== 0 || answer.stdout.trim() !== "linux") return undefined;
	const version = await run(engine, ["version", "--format", "{{.Client.Version}}"], INFO_TIMEOUT_MS);
	const located = await run(process.platform === "win32" ? "where" : "which", [engine], INFO_TIMEOUT_MS);
	const path = located.code === 0 ? located.stdout.split(/\r?\n/)[0].trim() : "";
	return { path: path || engine, version: version.code === 0 ? version.stdout.trim() : "" };
}

const isolationPath = (home: string) => join(home, ".pi", "agent", "pstack", "isolation.json");

// The file is user-editable and a host process later runs what it names, so only the two known programs survive.
export function readIsolation(home: string): IsolationRecord | undefined {
	try {
		const parsed = JSON.parse(readFileSync(isolationPath(home), "utf8"));
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.mentions)) return undefined;
		const { engine, enginePath, version, ...rest } = parsed;
		const record = { ...rest } as IsolationRecord;
		if (!ENGINES.includes(engine)) return record;
		record.engine = engine;
		if (typeof version === "string") record.version = version;
		const base = typeof enginePath === "string" ? (enginePath.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "") : "";
		if (base === engine) record.enginePath = enginePath;
		return record;
	} catch {
		return undefined;
	}
}

export function writeIsolation(home: string, record: IsolationRecord): void {
	mkdirSync(join(home, ".pi", "agent", "pstack"), { recursive: true });
	writeFileSync(isolationPath(home), `${JSON.stringify(record, null, "\t")}\n`);
}

function readHarness(o: Roots): Mention[] {
	const files = harnessFiles(o).flatMap((f) => {
		if (!existsSync(f.path)) return [];
		try {
			return [{ ...f, text: readFileSync(f.path, "utf8") }];
		} catch {
			return [];
		}
	});
	return findMentions(files);
}

/** The recorded engine if it still answers, else discovery again (written back). */
export async function resolveEngine(o: Roots & { run?: ExecLike; now: () => number }): Promise<IsolationRecord> {
	const recorded = readIsolation(o.home);
	if (recorded?.engine && (await engineAnswers(recorded.engine, o.run))) return recorded;

	const mentions = readHarness(o);
	const named = ENGINES.filter((e) => mentions.some((m) => m.engine === e));
	const answers = new Map<Engine, { path: string; version: string }>();
	const probe = async (e: Engine) => {
		const a = await engineAnswers(e, o.run);
		if (a) answers.set(e, a);
		return !!a;
	};
	const answering: Engine[] = [];
	for (const e of named) if (await probe(e)) answering.push(e);
	const onPath: Engine[] = [];
	if (answering.length === 0) for (const e of ENGINES) if (!named.includes(e) && (await probe(e))) onPath.push(e);

	const engine = pickEngine(mentions, answering, onPath);
	const found = engine && answers.get(engine);
	const record: IsolationRecord = { mentions, at: o.now() };
	if (engine && found) Object.assign(record, { engine, enginePath: found.path, version: found.version });
	writeIsolation(o.home, record);
	return record;
}
