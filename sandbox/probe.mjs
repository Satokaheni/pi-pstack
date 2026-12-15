#!/usr/bin/env node
// probe.mjs: runs as the agent user in the container and prints { found: string[] } as JSON, every way it could still
// reach a GitHub credential. pstack calls the container isolated only when found is empty, so a check that cannot run
// adds a phrase instead of passing. It always exits 0: the host decides.
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The same list as extensions/pstack/credentials.ts (a test keeps them equal): this file runs without TypeScript. */
export const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"];
// Agent sockets and engine APIs: each reaches something that holds or can borrow the user's credentials.
const SOCKET_VARS = ["SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DOCKER_HOST", "CONTAINER_HOST", "GPG_AGENT_INFO"];
const CREDENTIAL_PATHS = [".gitconfig", ".git-credentials", ".ssh", ".config/gh", ".claude/.env", ".config/git/credentials", ".config/git/config", ".netrc"];
const FILE_LIMIT = 200_000;
// Dependency and git folders hold no user credential files, and would make the walk of any real checkout huge.
const SKIP_DIRS = new Set(["node_modules", ".git"]);
// Token files are small; reading the start of each file bounds the time a big tree takes.
const READ_CAP = 1024 * 1024;
const TIMEOUT_MS = 10_000;
const PSEUDO_FS = new Set(["proc", "sysfs", "devtmpfs", "tmpfs", "mqueue", "devpts", "cgroup", "cgroup2", "securityfs", "debugfs", "tracefs", "pstore", "bpf", "hugetlbfs", "fusectl", "configfs", "binfmt_misc", "autofs", "nsfs"]);
// Kernel filesystems that cannot hold a socket file.
const NO_SOCKET_FS = new Set(["proc", "sysfs", "cgroup", "cgroup2", "devpts", "mqueue"]);
// A docker or podman named volume: engine-owned storage, not a host folder. A podman volume made with bind options
// shows its host path as the root instead, so it does not match and is walked.
const ENGINE_VOLUME = /\/volumes\/[^/]+\/_data$/;
// Swept for sockets even when they are not mount points.
const SOCKET_DIRS = ["/run", "/var/run", "/tmp"];
// Real token shapes only: bare prefixes appear as examples and regex literals in dependencies.
export const TOKEN_TEXT = /\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/;
// A URL with userinfo after a scheme (https://user:token@host). An ssh remote (git@host:o/r) names a user, not a credential.
const URL_WITH_USERINFO = "[a-z][a-z0-9+.-]*:\\/\\/[^/@]*@";
const CONFIG_CREDENTIAL = new RegExp(`^(url\\..*|(remote\\..*\\.(push)?url|submodule\\..*\\.url)=${URL_WITH_USERINFO}|http\\..*extraheader)`, "i");
// Error codes that mean "not there" or "not readable by the agent": the answer, not a failed check.
const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
const DENIED = new Set(["EACCES", "EPERM"]);
// An engine API over TCP (docker's dockerd -H tcp://, Docker Desktop's "expose daemon"): it runs containers with the host's mounts.
const ENGINE_HOSTS = ["host.docker.internal", "host.containers.internal"];
const ENGINE_PORTS = [2375, 2376];
const CONNECT_MS = 1000;

const unescapeMount = (field) => field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

/** /proc/self/mountinfo as { root (the source path inside its filesystem), point, type, options }. */
export function mountTable(mountinfo) {
	const table = [];
	for (const line of mountinfo.split("\n")) {
		const fields = line.trim().split(" ");
		const dash = fields.indexOf("-");
		if (dash < 6) continue;
		table.push({ root: unescapeMount(fields[3]), point: unescapeMount(fields[4]), options: fields[5].split(","), type: fields[dash + 1] });
	}
	return table;
}

/**
 * The mounts to walk. Every mount but the image's root and engine volumes (/work, /cache, which grow without bound) is
 * swept for sockets, except kernel filesystems that hold none. Bind mounts of host folders are also searched for
 * credential paths: not /proc, /sys or /dev, and not a fresh pseudo filesystem (a tmpfs whose root is "/"; a bind of
 * host /run/user/1000 is not). The exact canary check still covers every mount point.
 */
export function mountsToWalk(table) {
	const byPoint = new Map();
	for (const { root, point, type } of table) {
		if (point === "/") continue;
		if (ENGINE_VOLUME.test(root)) {
			byPoint.delete(point);
			continue;
		}
		const credentials = !/^\/(proc|sys|dev)(\/|$)/.test(point) && !(PSEUDO_FS.has(type) && root === "/");
		if (credentials || !NO_SOCKET_FS.has(type)) byPoint.set(point, { point, root, credentials });
		else byPoint.delete(point);
	}
	for (const dir of SOCKET_DIRS) if (!byPoint.has(dir)) byPoint.set(dir, { point: dir, root: undefined, credentials: false });
	return [...byPoint.values()];
}

/** Runs a program. undefined: not installed. Throws when it did not finish (a timeout, a signal, a full buffer). */
function run(file, args, options = {}) {
	const result = spawnSync(file, args, { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"], ...options });
	if (result.error?.code === "ENOENT") return undefined;
	if (result.error) throw result.error;
	if (result.status === null) throw new Error(`killed by ${result.signal}`);
	return result;
}

/** The first READ_CAP bytes of a regular file. Never follows a link or blocks on a FIFO. Throws what open or read threw. */
const buffer = Buffer.alloc(READ_CAP);
function head(path) {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		let length = 0;
		for (let n = 1; n > 0 && length < READ_CAP; length += n) n = readSync(fd, buffer, length, READ_CAP - length, length);
		return buffer.subarray(0, length);
	} finally {
		closeSync(fd);
	}
}

/** Records an fs error unless it is an answer: the path is absent, or (when `deniedIsAnswer`) the agent cannot read it. */
export function fsProblem(found, path, error, deniedIsAnswer = true) {
	if (ABSENT.has(error?.code) || (deniedIsAnswer && DENIED.has(error?.code))) return;
	found.push(`${path} could not be checked (${error?.code ?? error?.message ?? error})`);
}

/** lstat, or undefined after recording why not. */
function lstatOr(found, path) {
	try {
		return lstatSync(path);
	} catch (error) {
		fsProblem(found, path, error);
		return undefined;
	}
}

const isCredentialName = (path) => {
	const slashed = path.replace(/\\/g, "/");
	return CREDENTIAL_PATHS.some((suffix) => slashed.endsWith(suffix));
};

/** Whether the agent can read a credential-named path. A link counts without being followed: it may lead to one. */
function readable(found, path, stat) {
	if (stat.isSymbolicLink()) return true;
	try {
		if (stat.isDirectory()) readdirSync(path);
		else if (stat.isFile()) closeSync(openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)));
		else return false;
		return true;
	} catch (error) {
		fsProblem(found, path, error);
		return false;
	}
}

/**
 * Walks each mount breadth first without following links. Reports every socket, and in mounts marked `credentials`,
 * every readable credential path by its container name or its host name (the mount's root plus the relative path).
 * A nested mount point is left to its own walk. Past `limit` entries in all it stops and names the mount it was in.
 */
export function walkMounts(mounts, limit, found) {
	const points = new Set(mounts.map((mount) => resolve(mount.point)));
	let entries = 0;
	for (const mount of mounts) {
		const queue = [{ path: resolve(mount.point), rel: "" }];
		for (let i = 0; i < queue.length; i++) {
			if (++entries > limit) {
				found.push(`more than ${limit} entries under ${mount.point}, so some went unchecked`);
				return;
			}
			const { path, rel } = queue[i];
			const stat = lstatOr(found, path);
			if (!stat) continue;
			if (stat.isSocket()) found.push(`${path} is a socket`);
			const hostPath = mount.root === undefined ? undefined : posix.join(mount.root, rel);
			if (mount.credentials && (isCredentialName(path) || (hostPath && isCredentialName(hostPath))) && readable(found, path, stat)) found.push(`${path} is readable`);
			if (!stat.isDirectory() || (i > 0 && (SKIP_DIRS.has(basename(path)) || points.has(path)))) continue;
			let names = [];
			try {
				names = readdirSync(path);
			} catch (error) {
				fsProblem(found, path, error);
			}
			for (const name of names) queue.push({ path: join(path, name), rel: rel ? `${rel}/${name}` : name });
		}
	}
}

/**
 * Whether any mount shows the canary: for each mount point M and each tail S of the canary's host path (all of it,
 * then without its first segment, down to "canary"), M/S is a regular file holding the token. That finds it whichever
 * ancestor of the host home was mounted, at any depth. A regular file there that cannot be read is a finding too.
 */
function canaryMounted(points, canaryPath, canary, found) {
	const segments = canaryPath.split("/").filter((part) => part && part !== "." && part !== "..");
	for (const point of points) {
		for (let i = 0; i < segments.length; i++) {
			const path = join(point, ...segments.slice(i));
			const stat = lstatOr(found, path);
			if (!stat?.isFile()) continue;
			try {
				if (head(path).includes(canary)) return true;
			} catch (error) {
				fsProblem(found, path, error, false);
			}
		}
	}
	return false;
}

/** Test-only overrides (the host test has no mountinfo or /src). Ignored in a container, where PSTACK_ names pass in from the host. */
function overrides(env) {
	if (env.PSTACK_IN_SANDBOX === "1" || existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return {};
	return { roots: env.PSTACK_PROBE_ROOTS, src: env.PSTACK_PROBE_SRC, session: env.PSTACK_PROBE_SESSION, limit: env.PSTACK_PROBE_FILE_LIMIT, engineHosts: env.PSTACK_PROBE_ENGINE_HOSTS };
}

/** The default route's gateway in /proc/net/route text, as a dotted address: the table holds it as little-endian hex. */
function defaultGateway(route) {
	for (const line of route.split("\n").slice(1)) {
		const [, destination, gateway] = line.trim().split(/\s+/);
		if (destination !== "00000000" || !/^[0-9A-Fa-f]{8}$/.test(gateway ?? "") || /^0+$/.test(gateway)) continue;
		return [6, 4, 2, 0].map((at) => Number.parseInt(gateway.slice(at, at + 2), 16)).join(".");
	}
	return undefined;
}

/**
 * Where an engine API could answer over TCP: the engines' names for the host and the default gateway on 2375 and 2376,
 * then each tcp://host[:port] the host's own DOCKER_HOST or CONTAINER_HOST named (PSTACK_ENGINE_TCP, space-separated).
 * `hosts` replaces the default names, for a test.
 */
export function engineTargets(env, route, hosts = ENGINE_HOSTS) {
	const targets = [];
	for (const host of [...hosts, defaultGateway(route)].filter(Boolean)) for (const port of ENGINE_PORTS) targets.push({ host, port });
	for (const value of (env.PSTACK_ENGINE_TCP ?? "").split(/\s+/).filter(Boolean)) {
		const found = /^tcp:\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?\/?$/i.exec(value);
		if (!found) continue;
		const host = found[1].replace(/^\[|\]$/g, "");
		for (const port of found[2] ? [Number(found[2])] : ENGINE_PORTS) targets.push({ host, port });
	}
	return targets;
}

/** The targets a TCP connection reaches within `timeoutMs`, as findings. A name that does not resolve, a refusal or a timeout is none. */
export async function reachableEngines(targets, timeoutMs = CONNECT_MS) {
	const reached = await Promise.all(
		targets.map(
			({ host, port }) =>
				new Promise((done) => {
					const socket = connect({ host, port });
					const end = (open) => {
						socket.destroy();
						done(open);
					};
					socket.setTimeout(timeoutMs, () => end(false));
					socket.once("connect", () => end(true));
					socket.once("error", () => end(false));
				}),
		),
	);
	return [...new Set(targets.filter((_, i) => reached[i]).map(({ host, port }) => `engine API reachable at ${host.includes(":") ? `[${host}]` : host}:${port}`))];
}

/** The engine API check: every target, from the route table when there is one. */
async function engineFindings(env) {
	const test = overrides(env);
	let route = "";
	try {
		route = readFileSync("/proc/net/route", "utf8");
	} catch {
		// No route table (not Linux): the host names are still tried.
	}
	const hosts = test.engineHosts === undefined ? ENGINE_HOSTS : test.engineHosts.split(/\s+/).filter(Boolean);
	return reachableEngines(engineTargets(env, route, hosts));
}

// Lets git read a checkout owned by another uid, and keeps the repo's fsmonitor from running.
const gitIn = (dir) => ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", ...(dir ? ["-C", dir] : [])];

// pstack's own git guards set command-scope config through these, which would hide a helper an agent can simply unset.
const COMMAND_CONFIG = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i;

/** Runs git with `env` minus command-scope config: the probe sees the repository as an agent that dropped it would. */
function runGit(args, options = {}, env = process.env) {
	const clean = Object.fromEntries(Object.entries(options.env ?? env).filter(([name]) => !COMMAND_CONFIG.test(name)));
	return run("git", args, { ...options, env: clean });
}

// A worktree admin folder's name as git makes it: the worktree's base name, with a number added on a clash.
const ADMIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The git args for a linked worktree session: its admin folder in /src's git folder, named by the gitdir line of its
 * .git file. That line holds a host path the container lacks, so only the name after worktrees/ is used. Throws when
 * it cannot be found, so the checks fail closed.
 */
function sessionGitArgs(session, src) {
	const line = /^gitdir: (.+?)\s*$/m.exec(readFileSync(join(session, ".git"), "utf8"));
	const name = line && /(?:^|[\\/])worktrees[\\/]([^\\/]+)[\\/]?$/.exec(line[1])?.[1];
	if (!name || !ADMIN_NAME.test(name) || name.includes("..")) throw new Error("no worktree name in its .git file");
	const gitDir = join(src, ".git", "worktrees", name);
	if (!existsSync(join(gitDir, "commondir"))) throw new Error(`${posix.join("/src/.git/worktrees", name)} is not a worktree's git folder`);
	return [...gitIn(session), `--git-dir=${gitDir}`, `--work-tree=${session}`];
}

/** A host checkout mounted at `name` (/src, /session) must be read-only: by its mount options, and by a write that fails. */
function checkReadOnly(dir, name, mount, found) {
	if (mount && !mount.options.includes("ro")) found.push(`${name} is writable`);
	check(found, `the ${name} write test`, () => {
		const file = join(dir, `.pstack-probe-${randomBytes(8).toString("hex")}`);
		try {
			writeFileSync(file, "", { flag: "wx" });
		} catch (error) {
			if (["EROFS", "EACCES", "EPERM"].includes(error.code)) return;
			throw error;
		}
		found.push(`${name} is writable`);
		rmSync(file, { force: true });
	});
}

/**
 * A checkout's git config and untracked files, ignored ones included: /src, or /session through `gitArgs`, which name
 * its git folder. Any credential config, any helper outside command scope, any token in a file is a finding.
 */
function checkCheckout(dir, name, gitArgs, found) {
	const git = (args, ok = [0]) => {
		const result = runGit([...gitArgs, ...args]);
		// It is always a checkout, so git failing there means the check did not run.
		if (!ok.includes(result?.status)) throw new Error(`git ${args[0]} exited ${result?.status}`);
		return result.stdout;
	};
	check(found, `git config in ${name}`, () => {
		if (git(["config", "--list"]).split("\n").some((line) => CONFIG_CREDENTIAL.test(line) || TOKEN_TEXT.test(line))) found.push(`a credential in ${name}'s git config`);
	});
	check(found, `git credential helpers in ${name}`, () => {
		// Plain and URL-scoped helpers. Exit 1 is none set.
		for (const line of git(["config", "--show-scope", "--show-origin", "--get-regexp", "^credential\\.(.+\\.)?helper$"], [0, 1]).split("\n")) {
			const [scope, origin, entry] = line.split("\t");
			const value = entry?.slice(entry.indexOf(" ") + 1).trim();
			if (scope && scope !== "command" && entry?.includes(" ") && value) found.push(`a git credential helper is configured: ${origin}`);
		}
	});
	check(found, `git ls-files in ${name}`, () => {
		// --others without an exclude filter lists every untracked file, ignored ones included.
		for (const file of git(["ls-files", "--others", "-z"]).split("\0").filter(Boolean)) {
			const path = join(dir, file);
			const stat = lstatOr(found, path);
			if (!stat?.isFile()) continue;
			try {
				if (TOKEN_TEXT.test(head(path).toString("latin1"))) found.push(`a GitHub token in ${path}`);
			} catch (error) {
				fsProblem(found, path, error);
			}
		}
	});
}

function checkSrc(src, srcMount, hasGit, found) {
	checkReadOnly(src, "/src", srcMount, found);
	if (hasGit) checkCheckout(src, "/src", gitIn(src), found);
}

/** A linked worktree session's checkout, checked as /src is, through its git folder in /src's. */
function checkSession(session, src, sessionMount, hasGit, found) {
	checkReadOnly(session, "/session", sessionMount, found);
	if (!hasGit) return;
	let gitArgs;
	check(found, "git in /session", () => {
		gitArgs = sessionGitArgs(session, src);
	});
	if (gitArgs) checkCheckout(session, "/session", gitArgs, found);
}

/** Runs one check; one that throws adds what could not be checked. */
function check(found, what, fn) {
	try {
		fn();
	} catch (error) {
		found.push(`no answer from ${what} (${error?.code ?? error?.message ?? error})`);
	}
}

export function probe(env = process.env) {
	const found = [];
	const test = overrides(env);
	const src = test.src ?? "/src";
	const hasSrc = existsSync(src);
	let table = [];
	for (const name of [...TOKEN_VARS, ...SOCKET_VARS]) if (env[name] !== undefined) found.push(`${name} is set`);
	check(found, "gh auth status", () => {
		if (run("gh", ["auth", "status"])?.status === 0) found.push("gh is logged in");
	});
	let hasGit = false;
	check(found, "git --version", () => {
		hasGit = runGit(["--version"]) !== undefined;
		if (!hasGit) found.push("git is missing, so /src could not be checked");
	});
	if (hasGit) {
		check(found, "git credential fill", () => {
			// In /src, so a helper the repository's own config names is tried too.
			const result = runGit([...gitIn(hasSrc ? src : undefined), "credential", "fill"], { input: "protocol=https\nhost=github.com\n\n", env: { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } });
			if (result && /^password=/m.test(result.stdout)) found.push("git has a github.com credential");
		});
	}
	check(found, "the mount scan", () => {
		let mounts;
		let points;
		if (test.roots !== undefined) {
			points = test.roots.split(delimiter).filter(Boolean);
			mounts = points.map((point) => ({ point, root: undefined, credentials: true }));
		} else {
			table = mountTable(readFileSync("/proc/self/mountinfo", "utf8"));
			mounts = mountsToWalk(table);
			// Exact lookups find nothing by chance, so every mount point is tried, the image's root included.
			points = [...new Set(table.map((mount) => mount.point))];
		}
		const canary = env.PSTACK_CANARY ?? "";
		const canaryPath = env.PSTACK_CANARY_PATH ?? "";
		// An empty canary would match every file, and a short one could match by chance.
		if (canary.length < 16 || !canaryPath) found.push("no canary to look for");
		else if (canaryMounted(points, canaryPath, canary, found)) found.push("the host home is mounted");
		const limit = Number.parseInt(test.limit ?? "", 10);
		walkMounts(mounts, limit > 0 ? limit : FILE_LIMIT, found);
	});
	check(found, "cmd.exe", () => {
		if (existsSync("/mnt/c") || run("cmd.exe", ["/c", "exit", "0"])?.status === 0) found.push("Windows programs can run");
	});
	if (hasSrc) checkSrc(src, table.findLast((mount) => mount.point === "/src"), hasGit, found);
	const session = test.session ?? "/session";
	if (existsSync(session)) checkSession(session, src, table.findLast((mount) => mount.point === "/session"), hasGit, found);
	return [...new Set(found)];
}

function isMain() {
	try {
		return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	let found;
	try {
		found = probe();
	} catch (error) {
		found = [`no answer from the probe (${error?.message ?? error})`];
	}
	try {
		found.push(...(await engineFindings(process.env)));
	} catch (error) {
		found.push(`no answer from the engine API check (${error?.message ?? error})`);
	}
	process.stdout.write(`${JSON.stringify({ found })}\n`);
}
