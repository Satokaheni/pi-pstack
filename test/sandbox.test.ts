import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
