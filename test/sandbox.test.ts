import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";

const unused = (): never => {
	throw new Error("not used by launchPi");
};

test("PlainSandbox launches Pi with the prompt and agent files it wrote, and cleans them up", async () => {
	const sandbox = new PlainSandbox({ runCommand: unused, exec: unused, createWorktree: unused });
	let paths: Record<string, string> = {};
	const launch = await sandbox.launchPi("a1", { "task.md": "the task", "agent.md": "the role" }, "/repo", { PSTACK_DEPTH: "1" }, (given) => {
		paths = given;
		return ["--append-system-prompt", given["agent.md"], `@${given["task.md"]}`];
	});
	assert.equal(readFileSync(paths["task.md"], "utf8"), "the task");
	assert.equal(readFileSync(paths["agent.md"], "utf8"), "the role");
	assert.deepEqual(launch.args.slice(-3), ["--append-system-prompt", paths["agent.md"], `@${paths["task.md"]}`]);
	assert.equal(launch.cwd, "/repo");
	assert.deepEqual(launch.env, { PSTACK_DEPTH: "1" });
	launch.cleanup();
	assert.ok(!existsSync(paths["task.md"]) && !existsSync(paths["agent.md"]));
});

test("PlainSandbox sends SIGKILL after 5 s only to a run that has not exited", (t) => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
	Object.defineProperty(process, "platform", { ...platform, value: "linux" });
	t.after(() => Object.defineProperty(process, "platform", platform));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const signals: string[] = [];
	t.mock.method(process, "kill", (_pid: number, signal: string) => {
		signals.push(signal);
		return true;
	});
	const sandbox = new PlainSandbox({ runCommand: unused, exec: unused, createWorktree: unused });
	const stopped = (exitedAt: "never" | "after TERM" | "before") => {
		signals.length = 0;
		let exited = exitedAt === "before";
		void sandbox.stopRun("a1", 4242, () => exited);
		if (exitedAt === "after TERM") exited = true;
		t.mock.timers.tick(5000);
		return [...signals];
	};
	assert.deepEqual(stopped("never"), ["SIGTERM", "SIGKILL"]);
	// Its pid may belong to another process by now.
	assert.deepEqual(stopped("after TERM"), ["SIGTERM"]);
	assert.deepEqual(stopped("before"), []);
});

test("PlainSandbox.sessionFile is <root>/.pi/pstack/sessions/<id>.jsonl and the folder exists once a run with it starts", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pstack-plain-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sandbox = new PlainSandbox({ runCommand: unused, exec: unused, createWorktree: unused });
	const file = sandbox.sessionFile(root, "a7");
	assert.equal(file, join(root, ".pi", "pstack", "sessions", "a7.jsonl"));
	assert.equal(existsSync(join(root, ".pi")), false, "the getter makes nothing");
	const launch = await sandbox.launchPi("a7", { "task.md": "t" }, root, {}, (paths) => ["--session", file, `@${paths["task.md"]}`]);
	launch.cleanup();
	assert.ok(statSync(join(root, ".pi", "pstack", "sessions")).isDirectory());
});

test("PlainSandbox says whether a session file exists and removes only that file", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pstack-plain-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sandbox = new PlainSandbox({ runCommand: unused, exec: unused, createWorktree: unused });
	const file = sandbox.sessionFile(root, "a1");
	assert.equal(await sandbox.sessionExists(root, "a1"), false);
	await sandbox.removeSession(root, "a1");
	mkdirSync(join(root, ".pi", "pstack", "sessions"), { recursive: true });
	writeFileSync(file, "{}\n");
	writeFileSync(sandbox.sessionFile(root, "a2"), "{}\n");
	assert.equal(await sandbox.sessionExists(root, "a1"), true);
	await sandbox.removeSession(root, "a1");
	assert.equal(existsSync(file), false);
	assert.equal(await sandbox.sessionExists(root, "a2"), true, "only that file goes");
	// A folder where the file should be is neither a session nor removed: never a recursive delete.
	mkdirSync(join(sandbox.sessionFile(root, "a3"), "inside"), { recursive: true });
	assert.equal(await sandbox.sessionExists(root, "a3"), false);
	await assert.rejects(sandbox.removeSession(root, "a3"), /not a file/);
	assert.ok(existsSync(join(sandbox.sessionFile(root, "a3"), "inside")));
});
