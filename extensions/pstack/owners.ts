import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const HEARTBEAT_MS = 30_000;
export const STALE_MS = 120_000;

const LOCK_RETRY_MS = 50;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

/** A Pi process: an instance id chosen at startup and its pid. The pid alone is not enough, since Windows reuses pids. */
export interface Owner {
	instance: string;
	pid: number;
}

const pstackDir = (mainRoot: string): string => join(mainRoot, ".pi", "pstack");
const heartbeatFile = (mainRoot: string, instance: string): string =>
	join(pstackDir(mainRoot), "owners", `${instance}.json`);

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn`, retrying a few times on Windows-style transient file errors (another process has the file open). */
export function withRetry<T>(fn: () => T): T {
	for (let attempt = 0; ; attempt++) {
		try {
			return fn();
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (attempt >= 4 || code === undefined || !TRANSIENT.has(code)) throw err;
			sleepSync(25);
		}
	}
}

/** Writes JSON through a temp file in the same directory, then renames it over the old one. */
export function writeJsonAtomic(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	try {
		withRetry(() => renameSync(tmp, file));
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export function newInstanceId(): string {
	return randomBytes(8).toString("hex");
}

export function writeHeartbeat(mainRoot: string, owner: Owner, now: number = Date.now()): void {
	writeJsonAtomic(heartbeatFile(mainRoot, owner.instance), { pid: owner.pid, at: now });
}

/** Writes the heartbeat now and every HEARTBEAT_MS. The returned stop clears the timer and deletes the file. */
export function startHeartbeat(mainRoot: string, owner: Owner): () => void {
	writeHeartbeat(mainRoot, owner);
	const timer = setInterval(() => {
		try {
			writeHeartbeat(mainRoot, owner);
		} catch {
			// A missed beat is retried on the next tick; only STALE_MS without one marks the owner gone.
		}
	}, HEARTBEAT_MS);
	timer.unref();
	return () => {
		clearInterval(timer);
		rmSync(heartbeatFile(mainRoot, owner.instance), { force: true });
	};
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** True only when the owner's heartbeat is readable, names its pid, is at most STALE_MS old, and the pid is alive. */
export function ownerAlive(mainRoot: string, owner: Owner, now: number, pidAlive: (pid: number) => boolean): boolean {
	let beat: { pid?: unknown; at?: unknown };
	try {
		beat = JSON.parse(withRetry(() => readFileSync(heartbeatFile(mainRoot, owner.instance), "utf8")));
	} catch {
		return false;
	}
	if (beat?.pid !== owner.pid || typeof beat.at !== "number") return false;
	if (now - beat.at > STALE_MS) return false;
	return pidAlive(owner.pid);
}

/**
 * Runs `fn` holding `.pi/pstack/runs.lock`. Waits up to 5 s for another holder; a lock older than 30 s
 * is taken as left behind by a dead process and removed. The lock is always released.
 */
export function withLock<T>(mainRoot: string, fn: () => T): T {
	return withLockFile(join(pstackDir(mainRoot), "runs.lock"), fn);
}

/** `withLock` on any lock file: the same wait, stale rule and release. */
export function withLockFile<T>(file: string, fn: () => T): T {
	mkdirSync(dirname(file), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			closeSync(openSync(file, "wx"));
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		let age: number | undefined;
		try {
			age = Date.now() - statSync(file).mtimeMs;
		} catch {
			continue; // Released between our open and stat: try again at once.
		}
		if (age > LOCK_STALE_MS) {
			rmSync(file, { force: true });
			continue;
		}
		if (Date.now() >= deadline) throw new Error(`pstack: timed out waiting for ${file}`);
		sleepSync(LOCK_RETRY_MS);
	}
	try {
		return fn();
	} finally {
		rmSync(file, { force: true });
	}
}

function readOwner(file: string): Owner | undefined {
	try {
		const o = JSON.parse(readFileSync(file, "utf8"));
		return typeof o?.instance === "string" && typeof o.pid === "number" ? { instance: o.instance, pid: o.pid } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Makes `me` the window that drives the epic. Claims it when it has no owner (or an unreadable one),
 * when `me` already owns it, or when the current owner is not alive; otherwise returns false.
 */
export function claimEpic(
	mainRoot: string,
	slug: string,
	me: Owner,
	now: number,
	alive: (o: Owner) => boolean,
): boolean {
	const file = join(pstackDir(mainRoot), "epics", slug, "owner.json");
	return withLock(mainRoot, () => {
		const current = readOwner(file);
		const mine = current?.instance === me.instance && current.pid === me.pid;
		if (current && !mine && alive(current)) return false;
		writeJsonAtomic(file, { instance: me.instance, pid: me.pid, claimedAt: now });
		return true;
	});
}
