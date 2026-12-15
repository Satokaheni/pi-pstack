import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
	claimEpic,
	newInstanceId,
	type Owner,
	ownerAlive,
	STALE_MS,
	startHeartbeat,
	withLock,
	writeHeartbeat,
} from "../extensions/pstack/owners.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pstack-owners-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const heartbeatFile = (instance: string): string => join(root, ".pi", "pstack", "owners", `${instance}.json`);
const lockFile = (): string => join(root, ".pi", "pstack", "runs.lock");
const me: Owner = { instance: "a1", pid: 101 };
const now = 1_000_000_000;

test("newInstanceId is letters and digits and differs each call", () => {
	const a = newInstanceId();
	assert.match(a, /^[A-Za-z0-9]+$/);
	assert.notEqual(a, newInstanceId());
});

test("ownerAlive is false for a stale heartbeat even when the pid is alive", () => {
	writeHeartbeat(root, me, now - STALE_MS - 1);
	assert.equal(ownerAlive(root, me, now, () => true), false);
});

test("ownerAlive is false when the heartbeat is unreadable", () => {
	mkdirSync(join(root, ".pi", "pstack", "owners"), { recursive: true });
	writeFileSync(heartbeatFile(me.instance), '{"pid":');
	assert.equal(ownerAlive(root, me, now, () => true), false);
});

test("ownerAlive is false when the pid is gone", () => {
	writeHeartbeat(root, me, now);
	assert.equal(ownerAlive(root, me, now, () => false), false);
});

test("ownerAlive is false when the heartbeat names another pid", () => {
	writeHeartbeat(root, { instance: me.instance, pid: 202 }, now);
	assert.equal(ownerAlive(root, me, now, () => true), false);
});

test("ownerAlive is true for a fresh heartbeat and a live pid", () => {
	writeHeartbeat(root, me, now - STALE_MS);
	let asked: number | undefined;
	assert.equal(
		ownerAlive(root, me, now, (pid) => {
			asked = pid;
			return true;
		}),
		true,
	);
	assert.equal(asked, me.pid);
});

test("startHeartbeat writes at once and its stop deletes the file", () => {
	const owner: Owner = { instance: newInstanceId(), pid: process.pid };
	const stop = startHeartbeat(root, owner);
	try {
		const beat = JSON.parse(readFileSync(heartbeatFile(owner.instance), "utf8"));
		assert.equal(beat.pid, process.pid);
		assert.equal(typeof beat.at, "number");
	} finally {
		stop();
	}
	assert.equal(existsSync(heartbeatFile(owner.instance)), false);
});

test("withLock removes a lock older than 30 s", () => {
	mkdirSync(join(root, ".pi", "pstack"), { recursive: true });
	writeFileSync(lockFile(), "");
	const old = new Date(Date.now() - 31_000);
	utimesSync(lockFile(), old, old);
	assert.equal(
		withLock(root, () => {
			assert.equal(existsSync(lockFile()), true);
			return 7;
		}),
		7,
	);
	assert.equal(existsSync(lockFile()), false);
});

test("withLock releases the lock when fn throws", () => {
	assert.throws(
		() =>
			withLock(root, () => {
				throw new Error("boom");
			}),
		/boom/,
	);
	assert.equal(existsSync(lockFile()), false);
	assert.equal(withLock(root, () => "again"), "again");
});

test("claimEpic: a second live window is refused; it claims once the first is stale", () => {
	const other: Owner = { instance: "b2", pid: 202 };
	const ownerFile = join(root, ".pi", "pstack", "epics", "demo", "owner.json");
	const owner = (): Owner => {
		const { instance, pid } = JSON.parse(readFileSync(ownerFile, "utf8"));
		return { instance, pid };
	};
	assert.equal(claimEpic(root, "demo", me, now, () => true), true);
	assert.deepEqual(owner(), me);
	assert.equal(claimEpic(root, "demo", me, now, () => true), true);
	assert.equal(claimEpic(root, "demo", other, now, () => true), false);
	assert.deepEqual(owner(), me);
	assert.equal(claimEpic(root, "demo", other, now, (o) => o.instance !== me.instance), true);
	assert.deepEqual(owner(), other);
	assert.equal(existsSync(lockFile()), false);
});
