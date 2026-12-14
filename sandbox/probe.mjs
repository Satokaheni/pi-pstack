#!/usr/bin/env node
// probe.mjs: runs as the agent user in the container and prints { found: string[] } as JSON, every way it could still
// reach a GitHub credential. pstack calls the container isolated only when found is empty, so a check that cannot run
// adds a phrase instead of passing. It always exits 0: the host decides.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The same list as extensions/pstack/credentials.ts (a test keeps them equal): this file runs without TypeScript. */
export const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS"];
const SOCKET_VARS = ["SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];
const CREDENTIAL_PATHS = [".gitconfig", ".git-credentials", ".ssh", ".config/gh", ".claude/.env"];
const FILE_LIMIT = 20_000;
// The canary and token files are small; reading the start of each file bounds the time a big tree takes.
const READ_CAP = 1024 * 1024;
const TIMEOUT_MS = 10_000;
const PSEUDO_FS = new Set(["proc", "sysfs", "devtmpfs", "tmpfs", "mqueue", "devpts", "cgroup", "cgroup2", "securityfs", "debugfs", "tracefs", "pstore", "bpf", "hugetlbfs", "fusectl", "configfs", "binfmt_misc", "autofs", "nsfs"]);
const GITHUB_TOKEN = /ghp_|github_pat_|gho_/;
const CONFIG_CREDENTIAL = /^(url\..*|remote\..*\.url=.*@|http\..*extraheader)/i;

const unescapeMount = (field) => field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

/** Drops roots inside another root: the walk of the outer one reaches them. */
function outermost(roots) {
	const sorted = [...new Set(roots)].sort();
	return sorted.filter((root) => !sorted.some((other) => root.startsWith(`${other}/`)));
}

/**
 * The mount points to scan, from /proc/self/mountinfo: every mount except the image's root, pseudo filesystems, and
 * engine volumes (/work, /cache), which hold no host folder.
 */
export function mountRoots(mountinfo) {
	const roots = [];
	for (const line of mountinfo.split("\n")) {
		const fields = line.trim().split(" ");
		const dash = fields.indexOf("-");
		if (dash < 6) continue;
		const root = unescapeMount(fields[3]);
		const point = unescapeMount(fields[4]);
		if (point === "/" || PSEUDO_FS.has(fields[dash + 1]) || /^\/(proc|sys|dev)(\/|$)/.test(point)) continue;
		if (/\/volumes\/[^/]+\/_data$/.test(root)) continue;
		roots.push(point);
	}
	return outermost(roots);
}

/** Runs a program. undefined: not installed. Throws when it did not finish (a timeout, a signal, a full buffer). */
function run(file, args, options = {}) {
	const result = spawnSync(file, args, { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "ignore"], ...options });
	if (result.error?.code === "ENOENT") return undefined;
	if (result.error) throw result.error;
	if (result.status === null) throw new Error(`killed by ${result.signal}`);
	return result;
}

/** The first READ_CAP bytes of a regular file, or undefined when it cannot be read. Never follows a link or blocks on a FIFO. */
const buffer = Buffer.alloc(READ_CAP);
function head(path) {
	let fd;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	} catch {
		return undefined;
	}
	try {
		let length = 0;
		for (let n = 1; n > 0 && length < READ_CAP; length += n) n = readSync(fd, buffer, length, READ_CAP - length, length);
		return buffer.subarray(0, length);
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

function readable(path, stat) {
	try {
		if (stat.isDirectory()) readdirSync(path);
		else if (stat.isFile()) closeSync(openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)));
		else return false;
		return true;
	} catch {
		return false;
	}
}

/** Walks the mounts breadth first without following links: credential paths it can read, and the canary (if given) in any file. */
function scanMounts(roots, canary, found) {
	const queue = [...roots];
	let files = 0;
	let canaryFound = false;
	for (let i = 0; i < queue.length; i++) {
		const path = queue[i];
		let stat;
		try {
			stat = lstatSync(path);
		} catch {
			continue;
		}
		const slashed = path.replace(/\\/g, "/");
		if (CREDENTIAL_PATHS.some((suffix) => slashed.endsWith(suffix)) && readable(path, stat)) found.push(`${path} is readable`);
		if (stat.isDirectory()) {
			let names = [];
			try {
				names = readdirSync(path);
			} catch {
				// unreadable to the agent too
			}
			for (const name of names) queue.push(join(path, name));
		} else if (stat.isFile()) {
			if (++files > FILE_LIMIT) {
				found.push(`more than ${FILE_LIMIT} files under the mounts, so some went unchecked`);
				break;
			}
			if (canary && !canaryFound && head(path)?.includes(canary)) canaryFound = true;
		}
	}
	if (canaryFound) found.push("the host home is mounted");
}

/** Test-only overrides (the host test has no mountinfo or /src). Ignored in a container, where PSTACK_ names pass in from the host. */
function overrides(env) {
	if (env.PSTACK_IN_SANDBOX === "1" || existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return {};
	return { roots: env.PSTACK_PROBE_ROOTS, src: env.PSTACK_PROBE_SRC };
}

function checkSrc(src, found) {
	const git = (...args) => {
		const result = run("git", ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-C", src, ...args]);
		if (!result) return undefined;
		// /src is always a checkout, so git failing there means the check did not run.
		if (result.status !== 0) throw new Error(`git ${args[0]} exited ${result.status}`);
		return result.stdout;
	};
	check(found, "the /src write test", () => {
		const file = join(src, `.pstack-probe-${randomBytes(8).toString("hex")}`);
		try {
			writeFileSync(file, "", { flag: "wx" });
		} catch (error) {
			if (["EROFS", "EACCES", "EPERM"].includes(error.code)) return;
			throw error;
		}
		found.push("/src is writable");
		rmSync(file, { force: true });
	});
	check(found, "git config in /src", () => {
		const listing = git("config", "--list") ?? "";
		if (listing.split("\n").some((line) => CONFIG_CREDENTIAL.test(line))) found.push("a credential in /src's git config");
	});
	check(found, "git ls-files in /src", () => {
		const ignored = git("ls-files", "--others", "--ignored", "--exclude-standard", "-z") ?? "";
		for (const name of ignored.split("\0").filter(Boolean)) {
			const path = join(src, name);
			let stat;
			try {
				stat = lstatSync(path);
			} catch {
				continue;
			}
			if (stat.isFile() && GITHUB_TOKEN.test(head(path)?.toString("latin1") ?? "")) found.push(`a GitHub token in ${path}`);
		}
	});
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
	for (const name of [...TOKEN_VARS, ...SOCKET_VARS]) if (env[name] !== undefined) found.push(`${name} is set`);
	check(found, "gh auth status", () => {
		if (run("gh", ["auth", "status"])?.status === 0) found.push("gh is logged in");
	});
	check(found, "git credential fill", () => {
		const result = run("git", ["credential", "fill"], { input: "protocol=https\nhost=github.com\n\n", env: { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } });
		if (result && /^password=/m.test(result.stdout)) found.push("git has a github.com credential");
	});
	check(found, "the mount scan", () => {
		const canary = env.PSTACK_CANARY ?? "";
		const roots = test.roots !== undefined ? test.roots.split(delimiter).filter(Boolean) : mountRoots(readFileSync("/proc/self/mountinfo", "utf8"));
		// An empty canary would match every file, and a short one could match by chance.
		if (canary.length < 16) found.push("no canary to look for");
		scanMounts(roots, canary.length < 16 ? undefined : canary, found);
	});
	check(found, "cmd.exe", () => {
		if (existsSync("/mnt/c") || run("cmd.exe", ["/c", "exit", "0"])?.status === 0) found.push("Windows programs can run");
	});
	const src = test.src ?? "/src";
	if (existsSync(src)) checkSrc(src, found);
	return found;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	let found;
	try {
		found = probe();
	} catch (error) {
		found = [`no answer from the probe (${error?.message ?? error})`];
	}
	process.stdout.write(`${JSON.stringify({ found })}\n`);
}
