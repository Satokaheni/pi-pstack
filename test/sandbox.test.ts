import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";

const unused = (): never => {
	throw new Error("not used by launchPi");
};

test("PlainSandbox launches Pi with the prompt and agent files it wrote, and cleans them up", () => {
	const sandbox = new PlainSandbox({ runCommand: unused, exec: unused, createWorktree: unused });
	let paths: Record<string, string> = {};
	const launch = sandbox.launchPi("a1", { "task.md": "the task", "agent.md": "the role" }, "/repo", { PSTACK_DEPTH: "1" }, (given) => {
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
