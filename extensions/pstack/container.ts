// Container isolation: one hardened container per Pi session, and every agent-facing command is an `exec` into it.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { CAPS, exportFiles, pathProblem } from "../../sandbox/export-files.mjs";
import { emptyGhConfigDir, GIT_GUARDS, USER_ENV, withoutCredentials } from "./credentials.ts";
import { type Engine, type ExecLike, defaultExec, MAX_EXEC_OUTPUT, type StreamExecLike, streamExec } from "./engine.ts";
import { type CommandResult, MAX_OUTPUT, runTool, type ToolOutput } from "./mechanics.ts";
import { probeStatus } from "./probe.ts";
import { slugify } from "./runner.ts";
import { SANDBOX_SESSIONS_DIR } from "./runs.ts";
import { isSandboxPaused, killLocal, notBroughtBack, type PiLaunch, pathUnder, type Sandbox, SandboxPaused, type Tree } from "./sandbox.ts";
import { epicDir } from "./store.ts";

export interface ContainerConfig {
	engine: Engine;
	enginePath: string;
	image: string;
	/** pstack-<repo-hash>-<pid>-<generation>-<8 random hex>: a fresh container for each choice, never one adopted from before. */
	name: string;
	repoHash: string;
	mainRoot: string;
	/** The session's linked worktree, when the session is not in the main checkout: mounted read-only at /session. */
	session?: string;
	/** Read-write for the container: the host only reads from it, never writes. */
	outbox: string;
	/** This container's own host folder of run briefs, mounted read-only at /briefs, so nothing can be planted in it. */
	briefs: string;
	/** /roles/user. */
	readOnly: { host: string; sandbox: string }[];
	/** Host folders whose files the image holds at another path (imageDirs): read there, never mounted. */
	inImage?: { host: string; sandbox: string }[];
	/** ANTHROPIC_API_KEY / OPENAI_API_KEY */
	keys: Record<string, string>;
	/** orchestratorAllowTools, for status(). */
	outside: string[];
}

/** pi-pstack's tracked files in the image. */
export const PSTACK_IN_IMAGE = "/opt/pstack";
/** Where a session in a linked worktree sees it. */
export const SESSION = "/session";
const RUN_AGENT = "/opt/pstack/sandbox/run-agent.sh";
const EXPORT_FILES = "/opt/pstack/sandbox/export-files.mjs";
const REPO = "/work/repo.git";
const TREES = "/work/trees";
/** In-place runs' trees: the checkout's state at the run's start, committed, and the run's edits on top. */
const RUNS = "/work/runs";
/** The most a run's start patch or result bundle may be: the export limit for a whole folder. */
const RESULT_MAX = CAPS.total;
/** How the host diffs a run's start and result: every change as itself, whatever the user's diff settings. */
const DIFF_FLAGS = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=none"];
/** A patch's path prefixes, pinned: the user's diff.noprefix or diff.srcPrefix would make `apply -p1` drop a real folder. */
const PREFIXES = ["--src-prefix=a/", "--dst-prefix=b/"];
/** git's refusal of paths NTFS or HFS+ would read as .git, pinned on: the user's config may turn it off. */
const PROTECT = ["-c", "core.protectNTFS=true", "-c", "core.protectHFS=true"];
const NOT_COPIED = "Commit them, add them to .gitignore, or run the task with worktree: true.";
/**
 * Writes start-files.json's files into a run's tree in the container: node -e <this> <json> <tree>. The host made the list
 * from its checkout; still, no path leaves the tree, goes through a link or replaces a file.
 */
const WRITE_FILES = [
	'const fs = require("node:fs"), path = require("node:path");',
	"const [list, root] = process.argv.slice(1);",
	'for (const { path: rel, base64 } of JSON.parse(fs.readFileSync(list, "utf8")).files) {',
	'\tconst parts = rel.split("/");',
	'\tif (parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")) throw new Error(`${rel} is not a path in the tree`);',
	"\tlet at = root;",
	"\tfor (const part of parts.slice(0, -1)) {",
	"\t\tat = path.join(at, part);",
	"\t\tif (!fs.existsSync(at)) fs.mkdirSync(at);",
	"\t\telse if (!fs.lstatSync(at).isDirectory()) throw new Error(`${rel}: ${part} is not a folder`);",
	"\t}",
	'\tfs.writeFileSync(path.join(root, rel), Buffer.from(base64, "base64"), { flag: "wx" });',
	"}",
].join("\n");
/**
 * What syncEpic copies out of /work/epics/<slug>: the spec, the plans and the proof (spec section 4). Everything else in
 * the host epic folder is the host's own: state.json, and curator/, which holds the edits the user is asked to review.
 */
const EPIC_EXPORTS = ["spec.md", "plans", "proof"];
/** At most this many files are written per sync, and at most this many skipped ones are listed one by one. */
const EPIC_MAX_FILES = 2000;
const LISTED_SKIPS = 20;
/**
 * The bytes one sync may export. The listing comes back through the engine's stdout, which keeps only MAX_EXEC_OUTPUT
 * characters: base64 makes 3 bytes 4 characters, and 4 MiB is left for the JSON, the paths and the skipped list.
 */
export const EPIC_EXPORT_TOTAL = Math.floor(((MAX_EXEC_OUTPUT - 4 * 1024 * 1024) * 3) / 4);
/**
 * The container's user is uid 1000, which need not be the host user. What it writes under /outbox must still be readable
 * and removable by the host user, so those commands run with umask 000 (folders 0777, files 0666).
 */
export const OUTBOX_UMASK = 'umask 000 && exec "$@"';
export const openUmask = (command: string[]): string[] => ["sh", "-c", OUTBOX_UMASK, "sh", ...command];
const STOP_AGENT = "/opt/pstack/sandbox/stop-agent.sh";
const AGENT_DIR_SETUP = "/opt/pstack/sandbox/agent-dir.sh";
/** Pi's agent folder in the container: writable, unlike the image's /opt/pi-agent. agent-dir.sh makes it. */
const PI_AGENT_DIR = "/home/agent/pi-agent";
/** The environment name each provider's API key goes in by. */
export const PROVIDER_KEYS: Record<string, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };
const KEY_NAMES = Object.values(PROVIDER_KEYS);
const ENGINE_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 120_000;
const EPIC_COPY_TIMEOUT_MS = 120_000;
// stop-agent.sh waits up to 5 s between TERM and KILL.
const STOP_TIMEOUT_MS = 20_000;
// A file tool's command (a read, a listing): long enough for a large tree, short of hanging the session.
const TOOL_TIMEOUT_MS = 120_000;
// An engine restart removes the container, so a start is trusted this long and then checked again.
const RECHECK_MS = 10_000;
const SHUT_DOWN = "the sandbox is shut down";
export const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0];

/**
 * A folder holding per-container folders, made and kept 0700 so other host users cannot reach what is under it. A bind
 * mount does not need the container to traverse the parent. POSIX only: Windows modes mean nothing.
 */
export function privateParent(dir: string): void {
	mkdirSync(dir, { recursive: true });
	if (process.platform !== "win32") chmodSync(dir, 0o700);
}

/** The mode a host umask (077, say) may have masked: folders 0755, files 0644, so the container's uid 1000 can read them. */
function readableByContainer(file: string, folder: boolean): void {
	if (process.platform !== "win32") chmodSync(file, folder ? 0o755 : 0o644);
}

/**
 * The host folders the image holds a copy of: pi-pstack at /opt/pstack, and the npm packages Pi installs into its agent
 * folder (`agentDir`/npm) at the image's /opt/pi-agent/npm. Briefs and the main session's file tools read them there.
 */
export function imageDirs(pkgDir: string, agentDir: string): { host: string; sandbox: string }[] {
	return [
		{ host: pkgDir, sandbox: PSTACK_IN_IMAGE },
		{ host: path.join(agentDir, "npm"), sandbox: "/opt/pi-agent/npm" },
	];
}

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
		// Never a registry's image of that name: only the one ensureImage built or checked.
		"run", "--pull=never", "-d", "--name", c.name,
		"--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		// Without a mode, docker mounts /home/agent as root's with the image folder's mode, and uid 1000 cannot write it.
		// mode=1777 is /tmp's own, and both engines take it.
		"--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent:mode=1777",
		"--mount", "type=volume,src=pstack-cache,dst=/cache",
		"--mount", `type=volume,src=pstack-repo-${c.repoHash},dst=/work`,
		"--mount", bind(c.mainRoot, "/src", true),
		...(c.session ? ["--mount", bind(c.session, SESSION, true)] : []),
		"--mount", bind(c.outbox, "/outbox", false),
		"--mount", bind(c.briefs, "/briefs", true),
		...c.readOnly.flatMap((r) => ["--mount", bind(r.host, r.sandbox, true)]),
		"-e", "HOME=/home/agent", "-e", "npm_config_cache=/cache/npm", "-e", "PIP_CACHE_DIR=/cache/pip", "-e", "BUN_INSTALL_CACHE_DIR=/cache/bun",
		"-e", "PSTACK_IN_SANDBOX=1", "-e", `PI_CODING_AGENT_DIR=${PI_AGENT_DIR}`,
		// On the command line, so the empty values hold in every engine: a name-only -e may drop an empty one.
		...Object.entries(GIT_GUARDS).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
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

// A slug and a branch go into container paths, shell-free argv and host paths, so nothing else gets through.
function checkSlug(slug: string): string {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`${slug} is not a valid epic slug`);
	return slug;
}

function checkRef(ref: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes("..")) throw new Error(`${ref} is not a valid branch name`);
	return ref;
}

// The host force-fetches and deletes these branches, so only pstack's own story branches qualify.
function checkBranch(branch: string): string {
	checkRef(branch);
	if (!branch.startsWith("pstack/")) throw new Error(`${branch} is not a pstack/ branch`);
	return branch;
}

/** The tree's name, from a dir that must be /work/trees/<name>. */
function treeName(dir: string): string {
	const name = dir.startsWith(`${TREES}/`) ? dir.slice(TREES.length + 1) : "";
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..")) throw new Error(`${dir} is not a worktree under ${TREES}`);
	return name;
}

/**
 * The clone's name for a host ref: origin/x, a host branch, or a full sha. The clone fetches /src's refs under refs/src/.
 * No ref, or HEAD, is the main checkout's HEAD, as a host worktree would branch from.
 */
export function sandboxStartPoint(hostRef?: string): string {
	if (!hostRef || hostRef === "HEAD") return "refs/src/HEAD";
	if (/^[0-9a-f]{40}$/.test(hostRef)) return hostRef;
	checkRef(hostRef);
	return hostRef.startsWith("origin/") ? `refs/src/origin/${hostRef.slice("origin/".length)}` : `refs/src/heads/${hostRef}`;
}

const outputOf = (out: ToolOutput): string => `${out.stderr}${out.stdout}`.trim() || (out.error as Error).message;

/** Why the host must not write `dest` under `root`: a component below `root` that is a link, or a file with another name. */
function linkOnTheWay(root: string, dest: string): string | undefined {
	let at = root;
	for (const part of path.relative(root, dest).split(path.sep)) {
		at = path.join(at, part);
		let stat;
		try {
			stat = lstatSync(at);
		} catch {
			// Missing from here on: nothing below it exists either.
			return undefined;
		}
		const shown = path.relative(root, at).split(path.sep).join("/");
		if (stat.isSymbolicLink()) return `${shown} is a link on the host`;
		// Writing a hard-linked file changes the other name's content too.
		if (stat.isFile() && stat.nlink > 1) return `${shown} is a hard link on the host`;
	}
	return undefined;
}

/**
 * Copies a regular, single-link file to a new file `dest`, never through a link: checked by lstat, then the open file must
 * be the one checked. In chunks, so a huge file does not fill memory. False when `file` is not such a file; throws when it
 * holds more than `limit` bytes.
 */
function copyPlainFile(file: string, dest: string, limit = Number.POSITIVE_INFINITY): boolean {
	const seen = lstatSync(file);
	if (!seen.isFile() || seen.nlink !== 1) return false;
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const now = fstatSync(fd);
		if (!now.isFile() || now.nlink !== 1 || now.dev !== seen.dev || now.ino !== seen.ino) return false;
		const out = openSync(dest, "wx", 0o600);
		try {
			const chunk = Buffer.allocUnsafe(1024 * 1024);
			let copied = 0;
			for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
				copied += n;
				// Counted as read, so a file that grows after the stat still stops at the limit.
				if (copied > limit) throw new Error(`over ${limit} bytes`);
				writeSync(out, chunk, 0, n);
			}
		} finally {
			closeSync(out);
		}
		return true;
	} finally {
		closeSync(fd);
	}
}

// The id names a folder on the host and a file or tree in the container.
function checkRunId(id: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`${id} is not a valid run id`);
	return id;
}

/** A full commit id: sha-1, or sha-256 in a repository that uses it. */
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Who the container's own commits (a run's start and result) are by. */
const IDENT = ["-c", "user.name=pstack", "-c", "user.email=pstack@localhost", "-c", "commit.gpgsign=false"];
/** Tree entry modes the host never writes into the checkout: a link, and a submodule's commit. */
const LINK_MODES = new Set(["120000", "160000"]);
/**
 * What an in-place run may not change in the checkout: files that could run a command with the user's credentials at
 * pstack's next git call, when the user opens the checkout or commits, or that load into the user's own Pi session as
 * instructions. Matched after Unicode case folding: folders anywhere in the path, names exactly, names that start with a
 * prefix, and whole paths from the checkout's root.
 */
export const DENIED_PATHS = {
	// git's own; hook managers' (overcommit's plugins in .git-hooks); editors' and coding agents' task and rule files; Pi's
	// project skills (.agents/skills); Pi's and pstack's (test commands, roles, the extensions Pi loads).
	folders: [".git", ".husky", ".githooks", ".git-hooks", ".vscode", ".idea", ".claude", ".cursor", ".agents", ".pi"],
	// Submodule and filter settings, git-lfs's server, the pre-commit and overcommit hook managers, and the context files
	// Pi and other coding agents load from the cwd and every folder above it.
	names: [".gitmodules", ".gitattributes", ".lfsconfig", ".pre-commit-config.yaml", ".overcommit.yml", "agents.md", "agents.override.md", "claude.md", ".cursorrules", ".windsurfrules"],
	// lint-staged's, husky v4's and lefthook's settings, in each format they read (lefthook's also under .config/).
	prefixes: [".lintstagedrc", "lint-staged.config.", ".huskyrc", "husky.config.", "lefthook.", "lefthook-local.", ".lefthook.", ".lefthook-local."],
	// Copilot's repository instructions.
	paths: [".github/copilot-instructions.md"],
};

/**
 * A path segment as a case-insensitive file system may read it: HFS+ ignores some zero-width characters, NTFS reads
 * what follows a colon as a stream name (.git::$INDEX_ALLOCATION is .git) and drops trailing dots and spaces, and
 * both fold Unicode case. NTFS compares by upper case, so the upper case is lowered again: the dotless i (U+0131) reads as i.
 */
const fold = (part: string): string =>
	part
		.replace(/[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g, "")
		.normalize("NFKC")
		.toUpperCase()
		.toLowerCase()
		.split(":")[0]
		.replace(/[. ]+$/, "");

/** Whether an in-place run may not change `rel` in the checkout. `hooks` is core.hooksPath inside it, folded. */
function deniedPath(rel: string, hooks: string | undefined): boolean {
	const parts = rel.split(/[\\/]/).map(fold);
	const name = parts.at(-1) ?? "";
	if (parts.some((part) => DENIED_PATHS.folders.includes(part))) return true;
	// An 8.3 short name, such as GIT~1 for .git, can name any of them on Windows.
	if (process.platform === "win32" && parts.some((part) => /~\d/.test(part))) return true;
	if (DENIED_PATHS.names.includes(name) || DENIED_PATHS.prefixes.some((prefix) => name.startsWith(prefix))) return true;
	const joined = parts.join("/");
	if (DENIED_PATHS.paths.includes(joined)) return true;
	// A hooks folder that is the checkout itself makes any file a hook.
	return hooks !== undefined && (hooks === "" || joined === hooks || joined.startsWith(`${hooks}/`));
}

/**
 * `git diff --raw -z --no-abbrev` as entries: each path with its old and new mode. Undefined unless the whole listing is
 * well-formed records, so a change the host cannot read is never let through unchecked.
 */
export function rawEntries(listing: string): { path: string; modes: string[] }[] | undefined {
	if (listing === "") return [];
	if (!listing.endsWith("\0")) return undefined;
	const tokens = listing.slice(0, -1).split("\0");
	if (tokens.length % 2 !== 0) return undefined;
	const entries: { path: string; modes: string[] }[] = [];
	for (let i = 0; i < tokens.length; i += 2) {
		const head = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z][0-9]*$/.exec(tokens[i]);
		if (!head || tokens[i + 1] === "") return undefined;
		entries.push({ path: tokens[i + 1], modes: [head[1], head[2]] });
	}
	return entries;
}

export class ContainerSandbox implements Sandbox {
	readonly mode = "container";
	private starting: Promise<void> | undefined;
	private startedAt: number | undefined;
	private cloning: Promise<void> | undefined;
	private cloned = false;
	/** Set by shutdown: the session is over, so nothing starts again. */
	private closed = false;
	/** Why the engine stopped answering, once it did. */
	private lostWhy: string | undefined;
	/** Each in-place run's start commit in its tree, by run id. */
	private readonly starts = new Map<string, string>();
	/** Each in-place run's host checkout, by run id: the main checkout, or the session's linked worktree. Its result applies there. */
	private readonly checkouts = new Map<string, string>();
	/** The finish under way for each in-place run, by run id. It is here, and not in the module, so that a /reload keeps it. */
	private readonly finishing = new Map<string, Promise<string[]>>();

	constructor(
		private readonly c: ContainerConfig,
		private readonly run: ExecLike = defaultExec,
		private readonly now: () => number = Date.now,
		/** The host home: Pi's settings.json and pstack's empty gh config folder. */
		private readonly home: string = homedir(),
		/** The host's own git, with the trusted config and checks: it fetches exported bundles into the host repo. */
		private readonly hostExec: (file: string, args: string[], cwd: string) => Promise<ToolOutput> = runTool,
		/** The engine client with its output as it comes: the main session's bash and grep. */
		private readonly runStream: StreamExecLike = streamExec,
	) {}

	status(): string {
		return probeStatus(this.c.engine, [], this.c.outside);
	}

	get engine(): Engine {
		return this.c.engine;
	}

	/** The agent image tag this container runs. */
	get image(): string {
		return this.c.image;
	}

	/** The main checkout this container mounts at /src: the host repo exports and in-place runs go to, whatever cwd a model names. */
	get mainRoot(): string {
		return this.c.mainRoot;
	}

	/** Where the session's own checkout is in the container: /session for a linked worktree, else /src. */
	get workRoot(): string {
		return this.c.session ? SESSION : "/src";
	}

	/** True once the engine stopped answering or the sandbox was shut down: every call throws SandboxPaused from then on. */
	get lost(): boolean {
		return this.lostWhy !== undefined || this.closed;
	}

	/** Marks the engine gone and returns the error every call throws from now on. */
	private paused(why?: string): SandboxPaused {
		this.lostWhy ??= why ?? SHUT_DOWN;
		return new SandboxPaused(`the ${this.c.engine} engine stopped answering (${this.lostWhy})`);
	}

	/** Starts the container if needed. A container that cannot start means the engine is gone for this sandbox. */
	private async ready(): Promise<void> {
		if (this.lost) throw this.paused();
		try {
			await this.ensureStarted();
		} catch (error) {
			throw this.paused(firstLine((error as Error).message));
		}
	}

	/**
	 * One engine call. A failed exit is the command's own only while the container still runs: a down engine fails an
	 * exec with an ordinary exit 1, so each failure is confirmed by an inspect. If that fails, the engine is gone and this
	 * throws SandboxPaused.
	 */
	private async engineCall(args: string[], timeoutMs: number, opts?: { env?: Record<string, string> }): ReturnType<ExecLike> {
		if (this.lost) throw this.paused();
		let out: Awaited<ReturnType<ExecLike>>;
		try {
			out = await this.run(this.c.enginePath, args, timeoutMs, opts);
		} catch (error) {
			throw this.paused(firstLine((error as Error).message));
		}
		if (out.code === 0) return out;
		const down = await this.containerDown();
		if (down !== undefined) throw this.paused(down);
		return out;
	}

	/** Why the container is not running, asked now rather than from the 10 s cache; undefined while it runs. */
	private async containerDown(): Promise<string | undefined> {
		try {
			const inspect = await this.run(this.c.enginePath, ["container", "inspect", "-f", "{{.State.Running}}", this.c.name], ENGINE_TIMEOUT_MS);
			if (inspect.code === 0 && inspect.stdout.trim() === "true") return undefined;
			return firstLine(`${inspect.stderr ?? ""}${inspect.stdout}`) || `${this.c.name} is not running`;
		} catch (error) {
			return firstLine((error as Error).message);
		}
	}

	/** This container's briefs folder, there and 0755 whatever the host umask, under a parent kept 0700. */
	private briefsFolder(): void {
		privateParent(path.dirname(this.c.briefs));
		mkdirSync(this.c.briefs, { recursive: true });
		readableByContainer(this.c.briefs, true);
	}

	/** Starts the session's container unless it is running, checked at most every 10 s. Concurrent callers share one check. */
	ensureStarted(): Promise<void> {
		if (this.closed) return Promise.reject(new Error(SHUT_DOWN));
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
		privateParent(path.dirname(this.c.briefs));
		privateParent(path.dirname(this.c.outbox));
		mkdirSync(this.c.briefs, { recursive: true });
		mkdirSync(this.c.outbox, { recursive: true });
		// The container only reads the briefs: readable by uid 1000 whatever the host's umask.
		readableByContainer(this.c.briefs, true);
		// Written by the container's uid 1000, which may not be the host user; read, and removed, by the host user.
		if (process.platform !== "win32") chmodSync(this.c.outbox, 0o777);
		const started = await this.run(enginePath, args, START_TIMEOUT_MS);
		if (started.code !== 0) throw new Error(`Could not start container ${name}: ${`${started.stderr ?? ""}${started.stdout}`.trim()}`);
		// Shut down while `run` worked: the shutdown's removal came too early for this container.
		if (this.closed) {
			await this.run(enginePath, ["rm", "-f", name], ENGINE_TIMEOUT_MS);
			throw new Error(SHUT_DOWN);
		}
		const setup = await this.run(enginePath, ["exec", name, AGENT_DIR_SETUP], ENGINE_TIMEOUT_MS);
		if (setup.code !== 0) {
			// A running container is trusted as set up, so one whose setup failed must not stay.
			await this.run(enginePath, ["rm", "-f", name], ENGINE_TIMEOUT_MS);
			throw new Error(`Could not set up Pi's agent folder in container ${name}: ${`${setup.stderr ?? ""}${setup.stdout}`.trim()}`);
		}
		// Each run's Pi saves its session in the repo volume, which outlives the container.
		const sessions = await this.run(enginePath, ["exec", name, "mkdir", "-p", SANDBOX_SESSIONS_DIR], ENGINE_TIMEOUT_MS);
		if (sessions.code !== 0) {
			await this.run(enginePath, ["rm", "-f", name], ENGINE_TIMEOUT_MS);
			throw new Error(`Could not make the sessions folder in container ${name}: ${`${sessions.stderr ?? ""}${sessions.stdout}`.trim()}`);
		}
	}

	/** Removes the container and its briefs folder, for good; its volumes and the outbox stay. */
	async shutdown(): Promise<void> {
		this.closed = true;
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

	/** A failing command is a result; a container that cannot start, or an engine that stops answering, throws SandboxPaused. */
	async runCommand(command: string, dir: string, timeoutMs: number): Promise<CommandResult> {
		await this.ready();
		// A fresh id per call names the process group run-agent.sh records, so a timeout can stop all of it.
		const runId = `cmd-${randomBytes(8).toString("hex")}`;
		// Test and check commands are agent-written and call no model, so they get no API key.
		const env = sandboxEnv(process.env, {});
		const out = await this.engineCall(execArgs(this.c, { dir, env, interactive: false }, [RUN_AGENT, runId, "bash", "-c", command]), timeoutMs, { env });
		// The engine client was killed (a timeout, a signal) but the container runs: the command may still be running in it.
		if (out.code === null) await this.run(this.c.enginePath, ["exec", this.c.name, STOP_AGENT, runId], STOP_TIMEOUT_MS);
		const timedOut = out.timedOut === true;
		return { code: timedOut ? null : out.code, output: `${out.stdout}${out.stderr ?? ""}`.slice(-MAX_OUTPUT), timedOut };
	}

	/**
	 * A file tool's command (test, base64, the listing script, rg --files), as argv with no shell and no environment.
	 * Stdout keeps its first MAX_EXEC_OUTPUT bytes; `truncated` says more came. Aborts and times out as stream does.
	 */
	async exec(
		command: string[],
		dir = "/",
		o: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean; aborted: boolean; timedOut: boolean }> {
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let kept = 0;
		let truncated = false;
		const onData = (data: Buffer) => {
			const room = MAX_EXEC_OUTPUT - kept;
			if (data.length > room) truncated = true;
			if (room <= 0) return;
			const part = data.length > room ? data.subarray(0, room) : data;
			out.push(part);
			kept += part.length;
		};
		let errKept = 0;
		const onStderr = (data: Buffer) => {
			if (errKept >= MAX_OUTPUT) return;
			err.push(data);
			errKept += data.length;
		};
		const ran = await this.runInContainer(command, dir, {}, { onData, onStderr, signal: o.signal, timeoutMs: o.timeoutMs ?? TOOL_TIMEOUT_MS });
		return { ...ran, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), truncated };
	}

	/**
	 * A command whose output streams to `onData` (stderr to `onStderr` when given): the main session's bash and grep.
	 * It gets the PSTACK_ names only; it calls no model, so no API key.
	 */
	stream(
		command: string[],
		dir: string,
		o: { onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeoutMs?: number },
	): Promise<{ code: number | null; aborted: boolean; timedOut: boolean }> {
		return this.runInContainer(command, dir, sandboxEnv(process.env, {}), o);
	}

	/**
	 * Runs through run-agent.sh, so an abort or the timeout stops the command's whole group in the container, not only the
	 * engine client. A failed exit is confirmed by an inspect, as engineCall does.
	 */
	private async runInContainer(
		command: string[],
		dir: string,
		env: Record<string, string>,
		o: { onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeoutMs?: number },
	): Promise<{ code: number | null; aborted: boolean; timedOut: boolean }> {
		await this.ready();
		const runId = `tool-${randomBytes(8).toString("hex")}`;
		const stop = new AbortController();
		let timedOut = false;
		const onAbort = () => stop.abort();
		if (o.signal?.aborted) stop.abort();
		else o.signal?.addEventListener("abort", onAbort, { once: true });
		const timer =
			o.timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						stop.abort();
					}, o.timeoutMs);
		let out: { code: number | null };
		try {
			out = await this.runStream(this.c.enginePath, execArgs(this.c, { dir, env, interactive: false }, [RUN_AGENT, runId, ...command]), {
				env,
				onData: o.onData,
				onStderr: o.onStderr,
				signal: stop.signal,
			});
		} catch (error) {
			throw this.paused(firstLine((error as Error).message));
		} finally {
			clearTimeout(timer);
			o.signal?.removeEventListener("abort", onAbort);
		}
		// Killing the engine client leaves the command running in the container.
		if (stop.signal.aborted) {
			try {
				await this.run(this.c.enginePath, ["exec", this.c.name, STOP_AGENT, runId], STOP_TIMEOUT_MS);
			} catch {
				// The engine is gone, and the run with it: the inspect below says so.
			}
		}
		if (out.code !== 0) {
			const down = await this.containerDown();
			if (down !== undefined) throw this.paused(down);
		}
		return { code: out.code, aborted: stop.signal.aborted && !timedOut, timedOut };
	}

	async git(args: string[], dir: string): Promise<ToolOutput> {
		return this.gitRun(args, dir, false);
	}

	/** `open`: with umask 000, for a git command that writes under /outbox. */
	private async gitRun(args: string[], dir: string, open: boolean): Promise<ToolOutput> {
		await this.ready();
		const command = ["git", "-c", "safe.directory=*", ...args];
		const out = await this.engineCall(execArgs(this.c, { dir, env: {}, interactive: false }, open ? openUmask(command) : command), GIT_TIMEOUT_MS);
		const result: ToolOutput = { stdout: out.stdout, stderr: out.stderr ?? "" };
		if (out.code !== 0) result.error = new Error(`git ${args.join(" ")} failed in the container (exit ${out.code ?? "none"})`);
		return result;
	}

	/** A git command in the container that must succeed: throws with git's output. */
	private async mustGit(args: string[], dir: string, open = false): Promise<string> {
		const out = await this.gitRun(args, dir, open);
		if (out.error) throw new Error(`git ${args.join(" ")} failed in the container: ${outputOf(out)}`);
		return out.stdout;
	}

	/** The repo volume's clone of /src, made on first use. The volume outlives the container, so an existing clone is kept. */
	private ensureCloned(): Promise<void> {
		if (this.cloned) return Promise.resolve();
		this.cloning ??= (async () => {
			const existing = await this.git(["-C", REPO, "rev-parse", "--git-dir"], "/work");
			if (existing.error) await this.mustGit(["clone", "--bare", "/src", REPO], "/work");
		})()
			.then(() => {
				this.cloned = true;
			})
			.finally(() => {
				this.cloning = undefined;
			});
		return this.cloning;
	}

	/**
	 * A worktree in the repo volume, from the host's refs as /src has them now. `base` is a host ref. With none, the tree
	 * starts at the session's HEAD: a linked worktree's branch, or its commit when detached.
	 */
	async createWorktree(_mainRoot: string, label: string, id: string, base?: string): Promise<Tree> {
		const own = !base || base === "HEAD" ? await this.sessionHead() : undefined;
		let start = own ? undefined : sandboxStartPoint(base);
		const name = `${slugify(label)}-${id}`;
		const branch = checkBranch(`pstack/${name}`);
		const dir = `${TREES}/${name}`;
		treeName(dir);
		await this.ready();
		await this.ensureCloned();
		// /src's HEAD too: the clone's own HEAD is the one it had when cloned.
		await this.mustGit(["-C", REPO, "fetch", "/src", "+refs/heads/*:refs/src/heads/*", "+refs/remotes/origin/*:refs/src/origin/*", "+HEAD:refs/src/HEAD"], "/work");
		// The session's branch lives in the main repo's refs, so it came with the fetch above; a detached commit is fetched by its id.
		if (own) start = own.branch ? `refs/src/heads/${own.branch}` : await this.fetchCommit(own.sha);
		await this.mustGit(["-C", REPO, "worktree", "add", "-b", branch, dir, start as string], "/work");
		return { branch, dir };
	}

	/**
	 * A linked worktree session's HEAD, read on the host: its branch when it is on one git and the container both accept,
	 * and its commit. Undefined for a session in the main checkout.
	 */
	private async sessionHead(): Promise<{ branch?: string; sha: string } | undefined> {
		if (!this.c.session) return undefined;
		const sha = (await this.hostGit(["rev-parse", "--verify", "HEAD"], this.c.session)).trim();
		if (!SHA.test(sha)) throw new Error(`the session's HEAD is ${sha || "missing"}, not a commit`);
		const ref = await this.hostExec("git", ["symbolic-ref", "-q", "HEAD"], this.c.session);
		const full = ref.error ? "" : ref.stdout.trim();
		const branch = full.startsWith("refs/heads/") ? full.slice("refs/heads/".length) : undefined;
		return { branch: branch && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) && !branch.includes("..") ? branch : undefined, sha };
	}

	/** Fetches one commit from /src into the clone by its id, as refs/src/detached; refuses, saying why, when /src cannot serve it. */
	private async fetchCommit(sha: string): Promise<string> {
		const out = await this.git(["-C", REPO, "fetch", "--no-tags", "/src", `+${sha}:refs/src/detached`], "/work");
		if (out.error) throw new Error(`the session's HEAD is detached at ${sha}, which /src can't serve: ${outputOf(out)}`);
		return sha;
	}

	/**
	 * Removes the worktree and its branch from the clone, and the branch exportBranch fetched into the host repo if it is
	 * there. Each branch is deleted even when the worktree was not removed. Throws only SandboxPaused.
	 */
	async removeWorktree(mainRoot: string, tree: Tree): Promise<string | undefined> {
		try {
			treeName(tree.dir);
			checkBranch(tree.branch);
		} catch (error) {
			return `Could not remove worktree ${tree.dir}: ${(error as Error).message}`;
		}
		const lines: string[] = [];
		const removed = await this.git(["-C", REPO, "worktree", "remove", "--force", tree.dir], "/work");
		if (removed.error) lines.push(`Could not remove worktree ${tree.dir}: ${outputOf(removed)}`);
		const deleted = await this.git(["-C", REPO, "branch", "-D", tree.branch], "/work");
		if (deleted.error) lines.push(`Could not delete local branch ${tree.branch}: ${outputOf(deleted)}`);
		// A local host git op: the branch is there only once a story was exported. rev-parse --verify --quiet says "no such
		// branch" by exiting 1 with no output; any other failure (a refused call, say) is reported, not taken as absent.
		const onHost = await this.hostExec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${tree.branch}`], mainRoot);
		const absent = (onHost.error as { code?: unknown } | undefined)?.code === 1 && !`${onHost.stderr}${onHost.stdout}`.trim();
		if (onHost.error && !absent) lines.push(`Could not check for branch ${tree.branch} in the host repo: ${outputOf(onHost)}`);
		else if (!onHost.error) {
			const hostDeleted = await this.hostExec("git", ["branch", "-D", tree.branch], mainRoot);
			if (hostDeleted.error) lines.push(`Could not delete branch ${tree.branch} in the host repo: ${outputOf(hostDeleted)}`);
		}
		return lines.length > 0 ? lines.join("\n") : undefined;
	}

	/**
	 * Bundles the branch in the container into /outbox, then the host fetches a private copy of it into its own repo.
	 * The host only reads the outbox: it never writes there, and never follows a link in it.
	 */
	async exportBranch(mainRoot: string, tree: Tree, since?: string): Promise<void> {
		const branch = checkBranch(tree.branch);
		if (since !== undefined) checkRef(since);
		treeName(tree.dir);
		await this.ready();
		// A name of its own per call: two exports of one branch, or of a/b and a__b, never remove each other's bundle.
		const file = `${branch.replace(/\//g, "__")}-${randomBytes(8).toString("hex")}.bundle`;
		await this.mustGit(["-C", tree.dir, "bundle", "create", `/outbox/${file}`, `refs/heads/${branch}`, ...(since ? [`^${since}`] : [])], tree.dir, true);
		const exported = path.join(this.c.outbox, file);
		const tmp = mkdtempSync(path.join(tmpdir(), "pstack-bundle-"));
		const copy = path.join(tmp, "branch.bundle");
		try {
			let copied = false;
			try {
				copied = copyPlainFile(exported, copy);
			} catch {
				// Missing, or changed under the checks.
			}
			if (!copied) throw new Error(`the exported bundle for ${branch} is not a plain file`);
			// The bundle is model-made: only its one branch comes in (no tags, no submodules), and every object is checked.
			// Never by force: a host branch that moved on its own keeps its commits.
			const fetch = (refspec: string) => this.hostExec("git", ["-c", "fetch.fsckObjects=true", "fetch", "--no-tags", "--no-recurse-submodules", copy, refspec], mainRoot);
			const fetched = await fetch(`refs/heads/${branch}:refs/heads/${branch}`);
			if (fetched.error) {
				const diverged = await this.divergedBranch(mainRoot, branch, () => fetch(`+refs/heads/${branch}:refs/pstack/diverged/${branch}`));
				throw new Error(diverged ?? `git fetch of the exported bundle for ${branch} failed: ${outputOf(fetched)}`);
			}
		} finally {
			// The host's own private temp folder, which nothing else writes: unlike the outbox, it may be removed whole.
			rmSync(tmp, { recursive: true, force: true });
			try {
				if (lstatSync(exported).isFile()) unlinkSync(exported);
			} catch {
				// Gone already; a link or folder planted there is left alone.
			}
		}
	}

	/**
	 * After a refused fetch: when the host's branch has commits the tree's lacks, fetches the tree's tip beside it, at
	 * refs/pstack/diverged/<branch>, and says where both are. Undefined when the refusal had another cause.
	 */
	private async divergedBranch(mainRoot: string, branch: string, fetchAside: () => Promise<ToolOutput>): Promise<string | undefined> {
		const aside = `refs/pstack/diverged/${branch}`;
		const sha = async (ref: string) => {
			const out = await this.hostExec("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], mainRoot);
			return out.error ? undefined : out.stdout.trim();
		};
		const host = await sha(`refs/heads/${branch}`);
		if (!host || (await fetchAside()).error) return undefined;
		const tip = await sha(aside);
		const ancestor = await this.hostExec("git", ["merge-base", "--is-ancestor", host, aside], mainRoot);
		// Exit 1 is "not an ancestor"; anything else is git failing, which the refusal's own output explains better.
		if (tip && (ancestor.error as { code?: unknown } | undefined)?.code === 1) {
			return `the host's ${branch} (${host}) has commits the tree's does not, so it was kept; the tree's ${branch} (${tip}) is at ${aside}`;
		}
		await this.hostExec("git", ["update-ref", "-d", aside], mainRoot);
		return undefined;
	}

	/**
	 * Copies the checkout's HEAD, tracked diff and non-ignored untracked files into /work/runs/<id>, commits them as the
	 * start. Returns the tree dir: cwd's place in it. The checkout is the one cwd is in: the session's linked worktree
	 * (/session) or the main checkout (/src). The host sends the diff and the files through the read-only briefs mount,
	 * never the outbox, and removes them once the container has them.
	 */
	async startInPlace(mainRoot: string, cwd: string, id: string): Promise<string> {
		checkRunId(id);
		const inSandbox = this.toSandboxPath(cwd);
		const under = (mount: string) => inSandbox === mount || inSandbox.startsWith(`${mount}/`);
		const linked = this.c.session !== undefined && under(SESSION);
		const mount = linked ? SESSION : "/src";
		if (!under(mount)) throw new Error(`${cwd} is not in the checkout`);
		if (pathUnder(this.c.mainRoot, "/src", mainRoot) !== "/src") throw new Error(`${mainRoot} is not the checkout this container mounts at /src`);
		const checkout = linked ? (this.c.session as string) : mainRoot;
		const own = linked ? await this.sessionHead() : undefined;
		const head = own?.sha ?? (await this.hostGit(["rev-parse", "--verify", "HEAD"], checkout)).trim();
		if (!SHA.test(head)) throw new Error(`the checkout's HEAD is ${head || "missing"}, not a commit`);
		const files = await this.untrackedFiles(checkout);
		const dir = `${RUNS}/${id}`;
		// A run by an id used before is a new run: the old one's record must not become its base.
		for (const ref of [`refs/pstack/runs/${id}`, `refs/pstack/unapplied/${id}`]) await this.hostGit(["update-ref", "-d", ref], mainRoot);
		this.starts.delete(id);
		this.checkouts.delete(id);
		await this.ready();
		await this.ensureCloned();
		this.briefsFolder();
		const briefDir = path.join(this.c.briefs, id);
		// As in launchPi: a leftover folder goes (rmSync does not follow a final link), and nothing is opened that exists.
		rmSync(briefDir, { recursive: true, force: true });
		mkdirSync(briefDir);
		readableByContainer(briefDir, true);
		try {
			const patch = path.join(briefDir, "start.patch");
			// git writes the patch itself, so its bytes stay as they are whatever the files' encoding.
			await this.hostGit(["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative", "--ignore-submodules=all", ...PREFIXES, `--output=${patch}`, head], checkout);
			readableByContainer(patch, false);
			const size = statSync(patch).size;
			if (size > RESULT_MAX) throw new Error(`the checkout's uncommitted changes make a ${size}-byte patch, more than the ${RESULT_MAX} bytes that can go into the container. Commit them, or run the task with worktree: true.`);
			writeFileSync(path.join(briefDir, "start-files.json"), JSON.stringify({ files }), { encoding: "utf8", mode: 0o644, flag: "wx" });
			readableByContainer(path.join(briefDir, "start-files.json"), false);
			// The clone gets the checkout's HEAD now: /src's, or the session's branch (in the main repo's refs) or detached
			// commit. The tree starts at the commit the diff was made against.
			if (!own) await this.mustGit(["-C", REPO, "fetch", "/src", "+HEAD:refs/src/HEAD"], "/work");
			else if (own.branch) await this.mustGit(["-C", REPO, "fetch", "--no-tags", "/src", `+refs/heads/${own.branch}:refs/src/heads/${own.branch}`], "/work");
			else await this.fetchCommit(own.sha);
			await this.mustGit(["-C", REPO, "worktree", "add", "--detach", dir, head], "/work");
			if (size > 0) await this.mustGit(["-C", dir, "apply", "-p1", "--binary", "--whitespace=nowarn", `/briefs/${id}/start.patch`], dir);
			if (files.length > 0) await this.mustRun(["node", "-e", WRITE_FILES, `/briefs/${id}/start-files.json`, dir]);
			await this.mustGit(["-C", dir, "add", "-A"], dir);
			await this.mustGit(["-C", dir, ...IDENT, "commit", "-q", "--no-verify", "--allow-empty", "-m", "pstack-start"], dir);
			this.starts.set(id, (await this.mustGit(["-C", dir, "rev-parse", "HEAD"], dir)).trim());
			this.checkouts.set(id, checkout);
		} finally {
			try {
				rmSync(briefDir, { recursive: true, force: true });
			} catch {
				// A briefs folder left behind is harmless: the container cannot write it.
			}
		}
		return `${dir}${inSandbox.slice(mount.length)}`;
	}

	/** The start an in-place run's next finish diffs against: its start commit, or the result of its last applied finish. */
	startOf(runId: string): string | undefined {
		return this.starts.get(runId);
	}

	/** The host checkout an in-place run's changes apply to: the main checkout, or the session's linked worktree. */
	checkoutOf(runId: string): string | undefined {
		return this.checkouts.get(runId);
	}

	/**
	 * Takes back an in-place run that an earlier process started, from its record: its start and the host checkout its
	 * changes apply to. Touches no ref: once a finish has applied, the host's record (refs/pstack/runs/<runId>) is still
	 * what the next finish diffs against. Throws for a bad value, or when this process already knows the run differently.
	 */
	adoptRun(runId: string, start: string, checkout: string): void {
		checkRunId(runId);
		if (!/^[0-9a-f]{40}$/.test(start)) throw new Error(`${start} is not a full commit id`);
		if (!path.isAbsolute(checkout)) throw new Error(`${checkout} is not an absolute path`);
		const knownStart = this.starts.get(runId);
		const knownCheckout = this.checkouts.get(runId);
		if ((knownStart !== undefined && knownStart !== start) || (knownCheckout !== undefined && knownCheckout !== checkout)) {
			throw new Error(`run ${runId} is already known in this session with another start or checkout`);
		}
		this.starts.set(runId, start);
		this.checkouts.set(runId, checkout);
	}

	/**
	 * Removes an in-place run's tree, /work/runs/<runId>, from the clone; when git cannot (the folder is not a worktree it
	 * knows), the folder goes and git forgets any stale entry. removeWorktree takes only /work/trees.
	 */
	async removeRun(runId: string): Promise<void> {
		const dir = `${RUNS}/${checkRunId(runId)}`;
		await this.ready();
		const removed = await this.git(["-C", REPO, "worktree", "remove", "--force", dir], "/work");
		if (!removed.error) return;
		await this.mustRun(["rm", "-rf", dir]);
		await this.mustGit(["-C", REPO, "worktree", "prune"], "/work");
	}

	/**
	 * Commits the run's tree on its start in the container and brings that commit to the host as a bundle, into
	 * refs/pstack/unapplied/<runId>. The host then lists the changes from git's own tree diff, refuses links and files
	 * that could run a command with the user's credentials, makes the patch itself (prefixes pinned) and applies it to the
	 * checkout: as it is, else with --3way. The host never reads patch text an agent wrote. An applied result moves to
	 * refs/pstack/runs/<runId>, the host's record of where the run's next finish starts; one not applied stays in
	 * refs/pstack/unapplied/<runId>. Returns report lines; throws SandboxPaused, saying where the run's work is, when the
	 * engine stops answering.
	 *
	 * The start is the host's record when there is one, else this session's start for the run. A caller's `start` (say,
	 * one a resumed session read back from storage) must be a full sha in the run's tree, and once a finish has applied
	 * it must equal the host's record: storage the agent can write never picks the diff base after the first finish.
	 * When the host cannot write the record, memory stays at the old start too, and the line says so. startInPlace
	 * deletes an old record for its id, so a reused run id starts afresh.
	 *
	 * Two finishes of one run go one after the other, so the second diffs from where the first left off.
	 */
	async finishInPlace(mainRoot: string, runId: string, start?: string): Promise<string[]> {
		checkRunId(runId);
		const earlier = this.finishing.get(runId);
		const turn = (async () => {
			await earlier?.catch(() => undefined);
			return this.finishOnce(mainRoot, runId, start);
		})();
		this.finishing.set(runId, turn);
		try {
			return await turn;
		} finally {
			if (this.finishing.get(runId) === turn) this.finishing.delete(runId);
		}
	}

	private async finishOnce(mainRoot: string, runId: string, start?: string): Promise<string[]> {
		// The checkout the run started from: a linked worktree's result applies there. Its refs are the main repo's.
		const checkout = this.checkouts.get(runId) ?? mainRoot;
		const dir = `${RUNS}/${runId}`;
		const where = `Its work is in the volume at ${dir}.`;
		const notBack = (why: string) => [`${notBroughtBack(runId)}: ${why}. ${where}`];
		const resultRef = `refs/pstack/result/${runId}`;
		const hostRef = `refs/pstack/unapplied/${runId}`;
		const appliedRef = `refs/pstack/runs/${runId}`;
		// No such ref is no record; a ref that is there must be a commit.
		const record = await this.hostExec("git", ["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)", appliedRef], checkout);
		if (record.error) return notBack(`pstack could not read its record ${appliedRef} in ${checkout}: ${outputOf(record)}`);
		const recorded = record.stdout.split("\n").find((line) => line.startsWith(`${appliedRef} `))?.split(" ");
		if (recorded && (recorded[2] !== "commit" || !SHA.test(recorded[1]))) return notBack(`its record ${appliedRef} in ${checkout} is not a commit`);
		const applied = recorded?.[1];
		let from: string;
		try {
			await this.ready();
			if (start !== undefined) {
				if (!SHA.test(start)) return notBack(`${start} is not a full commit id`);
				if (applied && start !== applied) return notBack(`${start} is not where its last applied finish left it, ${applied} (${appliedRef} in ${checkout})`);
				if ((await this.git(["-C", dir, "cat-file", "-e", `${start}^{commit}`], dir)).error) return notBack(`${start} is not a commit in its tree`);
				from = start;
			} else {
				const known = applied ?? this.starts.get(runId);
				if (!known) return notBack("its start is not recorded in this session");
				from = known;
			}
			await this.mustGit(["-C", dir, "add", "-A"], dir);
			const tree = (await this.mustGit(["-C", dir, "write-tree"], dir)).trim();
			if (tree === (await this.mustGit(["-C", dir, "rev-parse", `${from}^{tree}`], dir)).trim()) return [`Run ${runId} changed no files.`];
			const result = (await this.mustGit(["-C", dir, ...IDENT, "commit-tree", tree, "-p", from, "-m", "pstack-result"], dir)).trim();
			await this.mustGit(["-C", dir, "update-ref", resultRef, result], dir);
			await this.mustRun(openUmask(["mkdir", "-p", `/outbox/runs/${runId}`]));
			// The start is not on the host yet: the bundle carries it, from the host's refs as fetched from /src on (/src's
			// HEAD, or a linked worktree's branch or commit), which the host has.
			await this.mustGit(["-C", dir, "bundle", "create", `/outbox/runs/${runId}/result.bundle`, resultRef, "--not", "--glob=refs/src/*"], dir, true);
		} catch (error) {
			if (isSandboxPaused(error)) throw new SandboxPaused(`${error.message}. Run ${runId}'s changes were not applied; they are in the volume at ${dir}.`);
			return notBack((error as Error).message);
		}
		const runs = path.join(this.c.outbox, "runs");
		const runDir = path.join(runs, runId);
		const tmp = mkdtempSync(path.join(tmpdir(), "pstack-result-"));
		try {
			// The host's private copy, read only through folders the container made: never through a link it planted.
			const copy = path.join(tmp, "result.bundle");
			let why: string | undefined;
			try {
				const plain = [runs, runDir].every((folder) => lstatSync(folder).isDirectory());
				if (!plain || !copyPlainFile(path.join(runDir, "result.bundle"), copy, RESULT_MAX)) why = "its result bundle is not a plain file";
			} catch (error) {
				why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "the container wrote no result bundle" : `its result bundle is ${(error as Error).message}`;
			}
			if (why) return notBack(why);
			// Only the one ref comes in, under refs/pstack/ (no tags, no submodules), and every object is checked.
			const fetched = await this.hostExec("git", [...PROTECT, "-c", "fetch.fsckObjects=true", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", copy, `+${resultRef}:${hostRef}`], checkout);
			if (fetched.error) return notBack(`git fetch of its result failed: ${outputOf(fetched)}`);
			const kept = `It is kept at ${hostRef} in ${checkout}.`;
			const type = await this.hostExec("git", ["cat-file", "-t", hostRef], checkout);
			const line = (await this.hostExec("git", ["rev-list", "--parents", "-n", "1", hostRef], checkout)).stdout.trim().split(/\s+/);
			const known = !(await this.hostExec("git", ["cat-file", "-e", `${from}^{commit}`], checkout)).error;
			if (type.error || type.stdout.trim() !== "commit" || line.length !== 2 || line[1] !== from || !known) {
				return [`Run ${runId}'s result was not applied: it is not one commit on its start ${from}. ${kept} ${where}`];
			}
			const result = line[0];
			const checked = await this.resultProblem(checkout, from, result);
			if ("problem" in checked) return [`Run ${runId}'s changes were not applied: ${checked.problem} ${kept} Compare it with ${from} before you take any of it.`];
			const patch = path.join(tmp, "result.patch");
			const made = await this.hostExec("git", ["diff", ...DIFF_FLAGS, ...PREFIXES, "--binary", "--no-color", `--output=${patch}`, from, result], checkout);
			if (made.error) return notBack(`git diff of its result failed: ${outputOf(made)}`);
			// An empty hooks folder of the host's own: no hook in the checkout runs.
			const hooks = path.join(tmp, "hooks").replace(/\\/g, "/");
			mkdirSync(hooks);
			const apply = (how: string[]) => this.hostExec("git", [...PROTECT, "-c", `core.hooksPath=${hooks}`, "apply", "-p1", "--whitespace=nowarn", ...how, "--binary", patch], checkout);
			const count = `${checked.files} file${checked.files === 1 ? "" : "s"}`;
			// The next finish starts from an applied result: the host's record first, then this session's memory, so the two agree.
			const moveStart = async (line: string): Promise<string[]> => {
				const moved = await this.hostExec("git", ["update-ref", appliedRef, result], checkout);
				if (moved.error) {
					return [line, `pstack could not record the new start of run ${runId} at ${appliedRef}: ${outputOf(moved)}. Its next finish starts from ${from} again, so it brings these edits again; its result is at ${hostRef}.`];
				}
				this.starts.set(runId, result);
				await this.hostExec("git", ["update-ref", "-d", hostRef], checkout);
				return [line];
			};
			if (!(await apply([])).error) return moveStart(`Applied run ${runId}'s changes to ${checkout} (${count}).`);
			// The user changed the same files meanwhile: git merges with the start's blobs, which the bundle brought.
			const merged = await apply(["--3way"]);
			if (!merged.error) return moveStart(`Applied run ${runId}'s changes to ${checkout} with a three-way merge (${count}); git also staged these edits in your index.`);
			return [
				`Run ${runId}'s changes did not apply cleanly to ${checkout}; git apply --3way said: ${outputOf(merged).slice(-2000)}. Files it merged with conflicts have conflict markers. The whole patch is kept at ${this.keep(patch, runId)}, and the result at ${hostRef}.`,
			];
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}

	/** A git command on the host through deps.exec (hooks off, the repo's config checked): its stdout, else throws with its output. */
	private async hostGit(args: string[], cwd: string): Promise<string> {
		const out = await this.hostExec("git", args, cwd);
		if (out.error) throw new Error(`git ${args[0]} failed in ${cwd}: ${outputOf(out)}`);
		return out.stdout;
	}

	/**
	 * The checkout's untracked files git does not ignore, read as export-files.mjs reads a folder: regular files within its
	 * limits, by names any host can hold. Throws, listing the ones that cannot go in.
	 */
	private async untrackedFiles(mainRoot: string): Promise<{ path: string; base64: string }[]> {
		const listed = (await this.hostGit(["ls-files", "--others", "--exclude-standard", "-z"], mainRoot)).split("\0").filter(Boolean);
		if (listed.length > EPIC_MAX_FILES) throw new Error(`the checkout has ${listed.length} untracked files, more than the ${EPIC_MAX_FILES} that can go into the container. ${NOT_COPIED}`);
		// A nested repository is listed as its folder: its files belong to its own repository.
		const nested = listed.filter((rel) => rel.endsWith("/"));
		const { files, skipped } = exportFiles(mainRoot, listed.filter((rel) => !rel.endsWith("/")));
		const refused = [
			...nested.map((rel) => `${rel} (a nested git repository)`),
			// One removed since the listing has nothing to copy.
			...skipped.filter((entry: { why: string }) => entry.why !== "missing").map((entry: { path: string; why: string }) => `${entry.path} (${entry.why})`),
		];
		if (refused.length > 0) {
			const more = refused.length > LISTED_SKIPS ? ` and ${refused.length - LISTED_SKIPS} more` : "";
			throw new Error(`the checkout's untracked files cannot all go into the container: ${refused.slice(0, LISTED_SKIPS).join(", ")}${more}. ${NOT_COPIED}`);
		}
		return files;
	}

	/**
	 * Why a run's result must not reach the checkout, from git's own diff of the two commits on the host, or how many files
	 * it changes: a link or submodule, a denied path, or a path that is a link in the checkout now.
	 */
	private async resultProblem(mainRoot: string, from: string, result: string): Promise<{ problem: string } | { files: number }> {
		const listing = await this.hostExec("git", ["diff", ...DIFF_FLAGS, "--raw", "-z", "--no-abbrev", from, result], mainRoot);
		if (listing.error) return { problem: `git could not compare it with its start: ${outputOf(listing).slice(-2000)}.` };
		const entries = rawEntries(listing.stdout);
		// The trees differ, so git must list something: an empty or unreadable list is refused, never let through.
		if (!entries || entries.length === 0) return { problem: "git's list of its changes could not be read." };
		// The hooks folder git config names for this checkout (pstack's own -c value has scope command).
		const config = await this.hostExec("git", ["config", "--show-scope", "--get-all", "core.hooksPath"], mainRoot);
		const unset = (config.error as { code?: unknown } | undefined)?.code === 1 && !`${config.stderr}${config.stdout}`.trim();
		if (config.error && !unset) return { problem: `pstack could not read core.hooksPath: ${outputOf(config)}.` };
		// git uses the last value; each line is "<scope>\t<value>".
		const value = config.stdout
			.split("\n")
			.filter((line) => line.includes("\t") && !line.startsWith("command\t"))
			.map((line) => line.slice(line.indexOf("\t") + 1).trim())
			.at(-1);
		let hooks: string | undefined;
		if (value) {
			const inside = path.relative(mainRoot, path.resolve(mainRoot, value.replace(/^~(?=[\\/])/, this.home)));
			if (inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) hooks = inside === "" ? "" : inside.split(path.sep).map(fold).join("/");
		}
		const touched = entries
			.filter((entry) => entry.modes.some((mode) => LINK_MODES.has(mode)) || deniedPath(entry.path, hooks) || linkOnTheWay(mainRoot, path.resolve(mainRoot, ...entry.path.split("/"))))
			.map((entry) => entry.path);
		if (touched.length > 0) {
			const more = touched.length > LISTED_SKIPS ? ` and ${touched.length - LISTED_SKIPS} more` : "";
			return { problem: `they touch ${touched.slice(0, LISTED_SKIPS).join(", ")}${more}: links, submodules, or git, hook, editor, agent, Pi or pstack settings, which could run a command with your credentials on the host.` };
		}
		return { files: entries.length };
	}

	/** Keeps a patch the host made and could not apply where no container reaches it: ~/.pi/agent/pstack/outbox/<repo-hash>/. Returns its path. */
	private keep(copy: string, id: string): string {
		const dir = path.join(this.home, ".pi", "agent", "pstack", "outbox", this.c.repoHash);
		mkdirSync(dir, { recursive: true });
		// A run can finish more than once, so each kept patch gets a name of its own.
		const kept = path.join(dir, `${this.c.name}-${id}-${randomBytes(4).toString("hex")}.patch`);
		copyFileSync(copy, kept, constants.COPYFILE_EXCL);
		return kept;
	}

	/** Writes `files` to the run's briefs folder and runs Pi by exec, through run-agent.sh so stopRun can stop it. */
	async launchPi(runId: string, files: Record<string, string>, cwd: string, env: NodeJS.ProcessEnv, args: (paths: Record<string, string>) => string[]): Promise<PiLaunch> {
		await this.ready();
		checkRunId(runId);
		const paths = Object.fromEntries(Object.keys(files).map((name) => [name, `/briefs/${runId}/${name}`]));
		const { piArgs, key } = this.modelAndKey(args(paths));
		const dir = this.sandboxDir(cwd);

		this.briefsFolder();
		const runDir = path.join(this.c.briefs, runId);
		// The container cannot write here; still, a leftover folder goes (rmSync does not follow a final link) and nothing
		// is opened that already exists.
		rmSync(runDir, { recursive: true, force: true });
		mkdirSync(runDir);
		readableByContainer(runDir, true);
		// Readable by the container's uid 1000, which need not be the host user. A brief holds no credential.
		for (const [name, content] of Object.entries(files)) writeFileSync(path.join(runDir, name), content, { encoding: "utf8", mode: 0o644, flag: "wx" });
		for (const name of Object.keys(files)) readableByContainer(path.join(runDir, name), false);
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
			if (/^\/(work|src|session)(\/|$)/.test(cwd)) return cwd;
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
		if (!name || !this.c.keys[name]) throw new Error(`${provider} has no API key, and isolated agents need one: add an api_key for it in auth.json, or stop the container engine to run agents on the host`);
		return { piArgs, key: { [name]: this.c.keys[name] } };
	}

	/** Why a run on `model` (provider/id, or none for Pi's default) cannot start here: no API key for its provider. Never the host instead. */
	keyProblem(model?: string): string | undefined {
		try {
			this.modelAndKey(model ? ["--model", model] : []);
			return undefined;
		} catch (error) {
			return (error as Error).message;
		}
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

	/**
	 * Makes the epic's folders in the volume, then copies the host's epic folder over it where the host's file is newer: a
	 * user's later edit wins, and a file an agent is still writing stays. Links are copied as links.
	 */
	async seedEpic(_mainRoot: string, slug: string): Promise<void> {
		const work = `/work/epics/${checkSlug(slug)}`;
		await this.ready();
		await this.mustRun(["mkdir", "-p", `${work}/plans`, `${work}/proof`]);
		await this.mustRun(["cp", "-RPu", `/src/.pi/pstack/epics/${slug}/.`, `${work}/`]);
	}

	/**
	 * Copies the agents' epic files (spec, plans, proof) to the host as data. export-files.mjs sends regular files only; the
	 * host checks each path again and never writes through a link. Returns lines for the files not copied.
	 */
	async syncEpic(mainRoot: string, slug: string): Promise<string[]> {
		checkSlug(slug);
		await this.ready();
		const out = await this.mustRun(["node", EXPORT_FILES, "--max-total", String(EPIC_EXPORT_TOTAL), `/work/epics/${slug}`, ...EPIC_EXPORTS]);
		let listing: { files?: unknown; skipped?: unknown };
		try {
			listing = JSON.parse(out);
		} catch {
			throw new Error("the epic folder's export printed no readable listing");
		}
		const files = Array.isArray(listing?.files) ? listing.files : [];
		const skipped = Array.isArray(listing?.skipped) ? listing.skipped : [];
		const refused: string[] = [];
		const notCopied = (rel: unknown, why: unknown) => refused.push(`Not copied from the epic folder: ${String(rel)} (${String(why)}).`);
		// A wanted path that does not exist yet (no spec in a small epic, say) is not a refusal.
		for (const entry of skipped) if (entry?.why !== "missing") notCopied(entry?.path, entry?.why);
		const root = epicDir(mainRoot, slug);
		let written = 0;
		for (const entry of files) {
			const rel = entry?.path;
			if (typeof rel !== "string" || typeof entry?.base64 !== "string") {
				notCopied(rel, "not a file entry");
				continue;
			}
			if (written >= EPIC_MAX_FILES) {
				notCopied(rel, `over ${EPIC_MAX_FILES} files`);
				continue;
			}
			const why = this.epicWriteProblem(mainRoot, root, rel);
			if (why) {
				notCopied(rel, why);
				continue;
			}
			const dest = path.resolve(root, ...rel.split("/"));
			try {
				mkdirSync(path.dirname(dest), { recursive: true });
				writeFileSync(dest, Buffer.from(entry.base64, "base64"));
				written++;
			} catch (error) {
				notCopied(rel, `could not write it: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
			}
		}
		const more = refused.length - LISTED_SKIPS;
		return more > 0 ? [...refused.slice(0, LISTED_SKIPS), `And ${more} more not copied from the epic folder.`] : refused;
	}

	/** Why the host must not write `rel` under the epic folder `root`, or undefined. */
	private epicWriteProblem(mainRoot: string, root: string, rel: string): string | undefined {
		const why = pathProblem(rel);
		if (why) return why;
		const parts = rel.split("/");
		// spec.md itself, or a file inside plans or proof: never the folders themselves, nor something under spec.md.
		if (rel !== "spec.md" && !((parts[0] === "plans" || parts[0] === "proof") && parts.length >= 2)) return "not spec.md or a file in plans or proof";
		// The epic folder is in the checkout: a hooks folder, a git folder or a context file Pi loads must not appear there.
		if (deniedPath(rel, undefined)) return "a git, hook, editor, agent or Pi settings path";
		const dest = path.resolve(root, ...rel.split("/"));
		const inside = path.relative(root, dest);
		if (!inside || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return "outside the epic folder";
		// From the checkout down: the container cannot write there (/src is read-only), but the host side is checked anyway.
		return linkOnTheWay(mainRoot, dest);
	}

	/** In the repo volume, so it outlives the container. A path only: start() makes the folder. */
	sessionFile(_mainRoot: string, runId: string): string {
		if (this.lost) throw this.paused();
		return `${SANDBOX_SESSIONS_DIR}/${checkRunId(runId)}.jsonl`;
	}

	async sessionExists(mainRoot: string, runId: string): Promise<boolean> {
		const file = this.sessionFile(mainRoot, runId);
		await this.ready();
		const out = await this.engineCall(execArgs(this.c, { dir: "/work", env: {}, interactive: false }, ["test", "-f", file]), ENGINE_TIMEOUT_MS);
		return out.code === 0;
	}

	async removeSession(mainRoot: string, runId: string): Promise<void> {
		const file = this.sessionFile(mainRoot, runId);
		await this.ready();
		await this.mustRun(["rm", "-f", file]);
	}

	/** A command in the container, outside any tree, that must succeed: returns its stdout, else throws with its output. */
	private async mustRun(command: string[]): Promise<string> {
		const out = await this.engineCall(execArgs(this.c, { dir: "/work", env: {}, interactive: false }, command), EPIC_COPY_TIMEOUT_MS);
		if (out.code !== 0) throw new Error(`${command.join(" ")} failed in the container (exit ${out.code ?? "none"}): ${`${out.stderr ?? ""}${out.stdout}`.trim().slice(-2000)}`);
		return out.stdout;
	}

	/**
	 * The session's linked worktree first (it may be inside the main checkout), then the main checkout, the read-only
	 * mounts, and the folders the image holds a copy of.
	 */
	toSandboxPath(hostPath: string): string {
		const places = [
			...(this.c.session ? [{ host: this.c.session, sandbox: SESSION }] : []),
			{ host: this.c.mainRoot, sandbox: "/src" },
			...this.c.readOnly,
			...(this.c.inImage ?? []),
		];
		const found = places.map((r) => pathUnder(r.host, r.sandbox, hostPath)).find((p) => p !== undefined);
		if (found === undefined) throw new Error(`${hostPath} is outside the sandbox`);
		return found;
	}
}
