import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import pstack, { type PstackDeps } from "../extensions/pstack/index.ts";
import type { CommandResult, OpenPrOptions } from "../extensions/pstack/mechanics.ts";
import { detectTestCommand, resolveTestCommand } from "../extensions/pstack/briefs.ts";
import { SubagentManager, type SpawnOptions, type SubagentRun } from "../extensions/pstack/runner.ts";
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";

const ALL_MODELS = [
	"anthropic/claude-opus-5",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-haiku-4-5",
	"openai/gpt-6-sol",
	"openai/gpt-5.4-mini",
];

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Records what the extension registers; tools, commands and handlers can then be called directly. */
function fakePi() {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const activeCalls: string[][] = [];
	const messages: string[] = [];
	const waiting: ((text: string) => void)[] = [];
	let active = ["read", "bash", "edit", "write", "grep", "find", "ls"];
	const api: Record<string, unknown> = {
		registerTool: (tool: { name: string }) => {
			tools.set(tool.name, tool);
			if (!active.includes(tool.name)) active.push(tool.name);
		},
		registerCommand: (name: string, options: unknown) => commands.set(name, options),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = [...names];
			activeCalls.push([...names]);
		},
		sendMessage: (message: { content: string }) => {
			messages.push(message.content);
			waiting.shift()?.(message.content);
		},
	};
	const pi = new Proxy(api, { get: (target, key: string) => (key in target ? target[key] : () => undefined) });
	const emit = async (event: string, payload: unknown, ctx: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
		return result;
	};
	// Rejects after 5 s, so a missing message fails the test instead of hanging it.
	const nextMessage = () =>
		new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("no message from the extension within 5 s")), 5000);
			waiting.push((text) => {
				clearTimeout(timer);
				resolve(text);
			});
		});
	return { pi: pi as never, tools, commands, emit, activeCalls, messages, nextMessage, active: () => active };
}

/** Starts no process: each run waits until the test finishes it. */
class FakeManager extends SubagentManager {
	readonly started: SpawnOptions[] = [];
	private readonly resolvers = new Map<string, (run: SubagentRun) => void>();

	constructor() {
		super(() => {});
	}

	override start(id: string, options: SpawnOptions): SubagentRun {
		this.started.push(options);
		const run: SubagentRun = {
			id,
			label: options.label,
			agent: options.agent,
			cwd: options.worktree?.dir ?? options.cwd,
			background: options.background,
			status: "running",
			startedAt: 0,
			cost: 0,
			turns: 0,
			output: "",
			stderr: "",
			role: options.role,
			story: options.story,
			stage: options.stage,
			done: new Promise((resolve) => this.resolvers.set(id, resolve)),
		};
		this.runs.push(run);
		return run;
	}

	finish(id: string, result: unknown): void {
		const run = this.runs.find((r) => r.id === id) as SubagentRun;
		run.status = "done";
		run.result = result;
		run.output = "done";
		this.resolvers.get(id)?.(run);
	}

	override stop(id: string): boolean {
		const run = this.runs.find((r) => r.id === id);
		if (!run || run.status !== "running") return false;
		run.status = "stopped";
		this.resolvers.get(id)?.(run);
		return true;
	}
}

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const base = realpathSync(mkdtempSync(join(tmpdir(), "pstack-wiring-")));
after(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
let repo: string;
let home: string;
let wt: string;

beforeEach(() => {
	n++;
	repo = join(base, `repo${n}`);
	home = join(base, `home${n}`);
	wt = join(base, `wt${n}`);
	mkdirSync(repo);
	mkdirSync(home);
	mkdirSync(wt);
	git(repo, "init", "-q");
	delete process.env.PSTACK_STAGE;
	delete process.env.PSTACK_SUBAGENT_MODEL;
});

afterEach(() => {
	delete process.env.PSTACK_STAGE;
});

interface Calls {
	commands: { command: string; cwd: string; timeoutMs: number }[];
	exec: { file: string; args: string[]; cwd: string }[];
	prs: OpenPrOptions[];
	notes: string[];
}

function setup(models = ALL_MODELS, testResult: CommandResult = { code: 0, output: "ok", timedOut: false }) {
	const fake = fakePi();
	const manager = new FakeManager();
	const calls: Calls = { commands: [], exec: [], prs: [], notes: [] };
	const deps: Partial<PstackDeps> = {
		manager,
		home,
		now: () => Date.UTC(2026, 11, 12, 9, 30),
		runCommand: async (command, cwd, timeoutMs) => {
			calls.commands.push({ command, cwd, timeoutMs });
			return testResult;
		},
		openPr: async (opts) => {
			calls.prs.push(opts);
			return "https://github.com/o/r/pull/9";
		},
		exec: async (file, args, cwd) => {
			calls.exec.push({ file, args, cwd });
			return { stdout: "", stderr: "" };
		},
		createWorktree: () => ({ branch: "pstack/s1-a1", dir: wt }),
		fetchPrState: async () => undefined,
	};
	pstack(fake.pi, deps);
	const ctx = {
		cwd: repo,
		hasUI: true,
		ui: {
			notify: (message: string) => calls.notes.push(message),
			confirm: async () => true,
			editor: async (_title: string, text?: string) => text,
			select: async () => undefined,
			input: async () => undefined,
			setWidget: () => {},
		},
		modelRegistry: {
			getAvailable: () => models.map((ref) => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1) })),
		},
		model: undefined,
		thinkingLevel: "off",
		sessionManager: { getEntries: () => [] },
	};
	const tool = (name: string, params: Record<string, unknown>) =>
		fake.tools.get(name).execute("call", params, undefined, undefined, ctx).then((r: { content: { text: string }[] }) => r.content[0].text);
	const command = (name: string, args: string) => fake.commands.get(name).handler(args, ctx);
	return { ...fake, manager, calls, ctx, tool, command, start: () => fake.emit("session_start", { reason: "startup" }, ctx) };
}

const story = (over: Partial<StoryState>): StoryState => ({
	spec: { id: "s1", title: "Add version endpoint", acceptance: ["GET /version answers"], dependsOn: [] },
	wave: 1,
	stage: "impl",
	rounds: {},
	extraRounds: {},
	risky: false,
	running: [],
	interrogateResults: [],
	...over,
});

function saveSmall(over: Partial<StoryState>, epic: Partial<EpicState> = {}): EpicState {
	const state: EpicState = { ...startEpic("Version endpoint", "small", Date.UTC(2026, 11, 12)), phase: "running", approved: true, ...epic };
	state.stories = { s1: story(over) };
	saveEpic(repo, state);
	return state;
}

const readState = (slug: string): EpicState => JSON.parse(readFileSync(join(epicDir(repo, slug), "state.json"), "utf8"));

test("registers epic, approve, auto, orchestrator, story", () => {
	const { tools, commands } = setup();
	assert.ok(tools.has("epic"));
	for (const name of ["approve", "auto", "orchestrator", "story", "replan"]) assert.ok(commands.has(name), name);
	assert.ok(!tools.has("submit_result"));
});

test("orchestrator mode drops edit and write", async () => {
	const { start, activeCalls } = setup();
	await start();
	const last = activeCalls.at(-1) as string[];
	assert.ok(last.includes("read") && last.includes("task"));
	assert.ok(!last.includes("edit") && !last.includes("write"));
});

test("bash write blocked in orchestrator mode", async () => {
	const { start, emit, command, ctx, active } = setup();
	await start();
	const call = { type: "tool_call", toolName: "bash", toolCallId: "t1", input: { command: "echo x > f" } };
	const blocked = (await emit("tool_call", call, ctx)) as { block: boolean; reason: string };
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /task/);
	assert.match(blocked.reason, /role/);
	assert.equal(await emit("tool_call", { ...call, input: { command: "git status" } }, ctx), undefined);
	await command("orchestrator", "off");
	assert.equal(await emit("tool_call", call, ctx), undefined);
	assert.ok(active().includes("edit") && active().includes("write"));
});

test("role-less task runs readonly in orchestrator mode", async () => {
	const { start, tool, manager } = setup();
	await start();
	const text = await tool("task", { description: "look around", prompt: "list files" });
	assert.match(text, /Started subagent/);
	assert.equal(manager.started[0].readonly, true);
});

test("role task refuses model param", async () => {
	const { start, tool } = setup();
	await start();
	const text = await tool("task", { role: "code-writer", story: "s1", model: "opus", description: "x", prompt: "y" });
	assert.match(text, /model/);
	assert.match(text, /role/);
});

test("missing role model fails loudly", async () => {
	const { start, tool, manager } = setup(ALL_MODELS.filter((m) => m !== "openai/gpt-6-sol"));
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	const text = await tool("task", { role: "spec-reviewer", description: "review spec", prompt: "review" });
	assert.match(text, /spec-reviewer/);
	assert.match(text, /openai\/gpt-6-sol/);
	assert.match(text, /spec-reviewer\.md/);
	assert.equal(manager.started.length, 0);
});

test("second epic refused", async () => {
	const { start, tool } = setup();
	await start();
	const first = await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	assert.match(first, /2026-12-12-checkout-flow/);
	const second = await tool("epic", { action: "start", name: "Other thing", size: "small" });
	assert.match(second, /Checkout flow/);
	assert.match(second, /refused|already/i);
	const status = await tool("epic", { action: "status" });
	assert.match(status, /2026-12-12-checkout-flow/);
	assert.match(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /\.pi\/pstack\//);
});

test("submit_result only in staged subagents", () => {
	process.env.PSTACK_STAGE = "code-review";
	const staged = setup();
	assert.ok(staged.tools.has("submit_result"));
	assert.equal(staged.tools.get("submit_result").parameters.properties.verdict !== undefined, true);
	delete process.env.PSTACK_STAGE;
	assert.ok(!setup().tools.has("submit_result"));
});

test("role spawn records the stage, sets env and builds the brief", async () => {
	const { start, tool, manager } = setup();
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	const text = await tool("task", { role: "spec-planner", description: "write spec", prompt: "The user wants a checkout flow." });
	assert.match(text, /Started subagent a1/);
	const options = manager.started[0];
	assert.equal(options.model, "anthropic/claude-opus-5");
	assert.equal(options.thinking, "high");
	assert.equal(options.readonly, false);
	assert.deepEqual(options.env, { PSTACK_ROLE: "spec-planner", PSTACK_STAGE: "spec", PSTACK_STORY: "" });
	assert.match(options.agentPrompt ?? "", /# Spec Planner/);
	assert.ok(options.prompt.includes(join(epicDir(repo, "2026-12-12-checkout-flow"), "spec.md")));
	const again = await tool("task", { role: "spec-planner", description: "write spec", prompt: "again" });
	assert.match(again, /already running/);
});

test("a finished run is recorded and the message names what is next", async () => {
	const { start, tool, manager, nextMessage } = setup();
	await start();
	await tool("epic", { action: "start", name: "Checkout flow", size: "epic" });
	await tool("task", { role: "spec-planner", description: "write spec", prompt: "p" });
	const message = nextMessage();
	manager.finish("a1", { summary: "A checkout flow." });
	const text = await message;
	assert.match(text, /spec-reviewer \(spec-review\)/);
	assert.equal(readState("2026-12-12-checkout-flow").phase, "spec-review");
});

test("auto mode auto-approves", async () => {
	const state = saveSmall({ stage: "tests" }, { phase: "awaiting-approval", approved: false });
	const { start, command, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("auto", "on");
	assert.match(await message, /[Aa]uto mode approved/);
	const saved = readState(state.slug);
	assert.equal(saved.approved, true);
	assert.equal(saved.phase, "running");
});

test("interrogator same-role double spawn refused", async () => {
	saveSmall({ stage: "interrogate", risky: true, worktree: wt, branch: "pstack/s1", base: "main", started: true });
	const { start, tool } = setup();
	await start();
	const first = await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" });
	assert.match(first, /Started/);
	const second = await tool("task", { role: "interrogator-a", story: "s1", description: "break it", prompt: "p" });
	assert.match(second, /interrogator-a/);
	assert.doesNotMatch(second, /Started/);
	const other = await tool("task", { role: "interrogator-b", story: "s1", description: "break it", prompt: "p" });
	assert.match(other, /Started/);
});

test("draft PR is marked ready instead of opening another", async () => {
	const url = "https://github.com/o/r/pull/4";
	const state = saveSmall({
		stage: "stuck",
		stuckAt: { loop: "thermo", stage: "thermo" },
		stuckReason: "the thermo loop used 3 of 3 rounds.",
		rounds: { thermo: 3 },
		prUrl: url,
		draft: true,
		worktree: wt,
		branch: "pstack/s1",
		base: "main",
		started: true,
	});
	const { start, command, calls, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("story", "s1 pass");
	await message;
	assert.equal(calls.prs.length, 0);
	assert.ok(calls.exec.some((c) => c.file === "gh" && c.args.join(" ") === `pr ready ${url}`));
	assert.ok(calls.exec.some((c) => c.file === "git" && c.args.join(" ") === "push -u origin pstack/s1"));
	assert.equal(readState(state.slug).stories.s1.stage, "done");
});

test("restart with testsPending re-runs tests", async () => {
	const state = saveSmall({ stage: "code", testsPending: true, testCommand: "npm test", worktree: wt, branch: "pstack/s1", started: true, running: ["a7"] });
	const { start, calls, nextMessage } = setup();
	const message = nextMessage();
	await start();
	await message;
	assert.deepEqual(calls.commands, [{ command: "npm test", cwd: wt, timeoutMs: 600_000 }]);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code-review");
	assert.equal(saved.testsPending, undefined);
	assert.deepEqual(saved.running, []);
});

test("test command: configured, then reported, then detected", () => {
	const dir = (files: Record<string, string>) => {
		const d = mkdtempSync(join(base, "detect-"));
		for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), body);
		return d;
	};
	assert.equal(detectTestCommand(dir({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) })), "npm test");
	assert.equal(detectTestCommand(dir({ "package.json": JSON.stringify({ scripts: {} }) })), undefined);
	assert.equal(detectTestCommand(dir({ "pyproject.toml": "" })), "pytest");
	assert.equal(detectTestCommand(dir({ "pytest.ini": "" })), "pytest");
	assert.equal(detectTestCommand(dir({ "Cargo.toml": "" })), "cargo test");
	assert.equal(detectTestCommand(dir({ "go.mod": "" })), "go test ./...");
	assert.equal(detectTestCommand(dir({})), undefined);
	const npm = dir({ "package.json": JSON.stringify({ scripts: { test: "x" } }) });
	assert.equal(resolveTestCommand({ ...DEFAULT_WORKFLOW, testCommand: "make check" }, story({ testCommand: "pytest" }), npm), "make check");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({ testCommand: "pytest" }), npm), "pytest");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({}), npm), "npm test");
	assert.equal(resolveTestCommand(DEFAULT_WORKFLOW, story({}), undefined), undefined);
});

test("a failed review reruns its proof, appends lessons and pastes the blockers", async () => {
	const state = saveSmall({ stage: "code-review", worktree: wt, branch: "pstack/s1", base: "main", started: true, testCommand: "npm test" });
	const { start, tool, manager, calls, nextMessage } = setup(ALL_MODELS, { code: 1, output: "1 failing", timedOut: false });
	await start();
	assert.match(await tool("task", { role: "code-reviewer", story: "s1", description: "review code", prompt: "p" }), /Started/);
	const message = nextMessage();
	manager.finish("a1", {
		verdict: "fail",
		findings: [{ title: "GET /version 500s", severity: "blocker", proven: true, command: "npm test", excerpt: "1 failing" }],
	});
	const text = await message;
	assert.deepEqual(calls.commands, [{ command: "npm test", cwd: wt, timeoutMs: 120_000 }]);
	assert.match(text, /GET \/version 500s \(`npm test` printed: 1 failing\)/);
	assert.match(text, /story s1: spawn code-writer \(code\)/);
	const saved = readState(state.slug).stories.s1;
	assert.equal(saved.stage, "code");
	assert.equal(saved.rounds.code, 1);
	assert.match(readFileSync(join(repo, ".pi", "pstack", "lessons-learned.md"), "utf8"), /code-writer · GET \/version 500s/);
});

test("drop closes the PR and issue and removes the worktree and local branch", async () => {
	const url = "https://github.com/o/r/pull/4";
	const state = saveSmall({ stage: "code", prUrl: url, draft: true, issue: 12, worktree: wt, branch: "pstack/s1", base: "main", started: true });
	state.stories.s2 = story({ spec: { id: "s2", title: "Header", acceptance: [], dependsOn: ["s1"] }, wave: 2 });
	state.order = ["s1", "s2"];
	saveEpic(repo, state);
	const { start, command, calls, nextMessage } = setup();
	await start();
	const message = nextMessage();
	await command("story", "s1 drop");
	await message;
	const ran = calls.exec.map((c) => `${c.file} ${c.args.join(" ")}`);
	assert.deepEqual(ran, [`gh pr close ${url}`, "gh issue close 12 --reason not planned", `git worktree remove --force ${wt}`, "git branch -D pstack/s1"]);
	const saved = readState(state.slug);
	assert.equal(saved.stories.s1.stage, "dropped");
	assert.equal(saved.stories.s2.stage, "blocked");
});
