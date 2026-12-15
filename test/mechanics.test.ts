import assert from "node:assert/strict";
import { test } from "node:test";
import type { EpicState, StoryState } from "../extensions/pstack/epic.ts";
import { prBody, runCommand } from "../extensions/pstack/mechanics.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";

const story = (over: Partial<StoryState> = {}): StoryState => ({
	spec: { id: "s1", title: "Add Slack alerts", acceptance: ["posts a message", "retries once"], dependsOn: [] },
	wave: 0,
	stage: "pr",
	rounds: {},
	extraRounds: {},
	risky: false,
	running: [],
	interrogateResults: [],
	...over,
});
const epic = (): EpicState => ({
	slug: "2026-12-12-alerts",
	name: "Alerts",
	size: "epic",
	steps: DEFAULT_STEPS,
	phase: "running",
	approved: true,
	rounds: {},
	extraRounds: {},
	stories: {},
	order: [],
	running: [],
	createdAt: 0,
});

test("runCommand reports exit code and output", async () => {
	const r = await runCommand(`node -e "console.log('hi');process.exit(3)"`, process.cwd(), 20000);
	assert.equal(r.code, 3);
	assert.match(r.output, /hi/);
	assert.equal(r.timedOut, false);
});

test("runCommand keeps a character that two chunks of output share", async () => {
	// The first write ends after the first byte of the é.
	const script = "const b=Buffer.from('café');process.stdout.write(b.subarray(0,4),()=>setTimeout(()=>process.stdout.write(b.subarray(4)),100))";
	assert.equal((await runCommand(`node -e "${script}"`, process.cwd(), 20000)).output, "café");
	assert.equal((await runCommand(`node -e "${script.replaceAll("stdout", "stderr")}"`, process.cwd(), 20000)).output, "café");
});

test("runCommand times out", async () => {
	const start = Date.now();
	const r = await runCommand(`node -e "setTimeout(()=>{},5000)"`, process.cwd(), 200);
	assert.equal(r.timedOut, true);
	assert.ok(Date.now() - start < 4000, "kill should end the command well before it finishes");
});

test("runCommand resolves when the cwd is bad", async () => {
	const r = await runCommand("echo hi", "Z:/definitely/not/here", 5000);
	assert.equal(typeof r.output, "string");
	assert.notEqual(r.code, 0);
});

test("prBody has proof and closes", () => {
	const s = story({
		issue: 12,
		plan: { summary: "x", proofMethod: "none", proofDetail: "Slack integration", ports: [] },
	});
	const body = prBody(epic(), s, "code-review: pass", "Not provable here.");
	assert.match(body, /## Story/);
	assert.match(body, /- posts a message/);
	assert.match(body, /## Runtime proof/);
	assert.match(body, /Slack integration/);
	assert.match(body, /## Reviews\n\ncode-review: pass/);
	assert.ok(body.trimEnd().endsWith("Closes #12"));
});

test("prBody omits Closes without an issue", () => {
	assert.doesNotMatch(prBody(epic(), story(), "r", "p"), /Closes/);
});
