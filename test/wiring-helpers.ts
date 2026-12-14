// Shared by the wiring tests: a fake Pi, a manager that starts no process, temp repositories and the extension set up with fakes.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import pstack, { type PstackDeps } from "../extensions/pstack/index.ts";
import type { CommandResult, OpenPrOptions } from "../extensions/pstack/mechanics.ts";
import { SubagentManager, type SpawnOptions, type SubagentRun } from "../extensions/pstack/runner.ts";
import { PlainSandbox } from "../extensions/pstack/sandbox.ts";
import { epicDir, saveEpic } from "../extensions/pstack/store.ts";

export const ALL_MODELS = [
	"anthropic/claude-opus-5",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-haiku-4-5",
	"openai/gpt-6-sol",
	"openai/gpt-5.4-mini",
];

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Records what the extension registers; tools, commands and handlers can then be called directly. */
export function fakePi() {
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
	// Every call the extension makes on this Pi, by name, so a test can tell a replaced session was left alone.
	const log: string[] = [];
	const pi = new Proxy(api, {
		get: (target, key: string) => {
			const value = key in target ? target[key] : () => undefined;
			return typeof value === "function" ? (...args: unknown[]) => (log.push(key), (value as (...a: unknown[]) => unknown)(...args)) : value;
		},
	});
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
	return { pi: pi as never, tools, commands, emit, activeCalls, messages, nextMessage, active: () => active, log };
}

/** Starts no process: each run waits until the test finishes it. */
export class FakeManager extends SubagentManager {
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

	override stopAll(): void {
		for (const run of this.running()) this.stop(run.id);
	}

	override stop(id: string): boolean {
		const run = this.runs.find((r) => r.id === id);
		if (!run || run.status !== "running") return false;
		run.status = "stopped";
		this.resolvers.get(id)?.(run);
		return true;
	}
}

export const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const base = realpathSync(mkdtempSync(join(tmpdir(), "pstack-wiring-")));
let n = 0;

/** This test's repository, home and worktree folders. */
export const dirs = { repo: "", home: "", wt: "" };

/** Call from beforeEach: fresh folders, a git repository, and no pstack variables from the environment. */
export function freshDirs(): void {
	n++;
	dirs.repo = join(base, `repo${n}`);
	dirs.home = join(base, `home${n}`);
	dirs.wt = join(base, `wt${n}`);
	mkdirSync(dirs.repo);
	mkdirSync(dirs.home);
	mkdirSync(dirs.wt);
	git(dirs.repo, "init", "-q");
	for (const name of ["PSTACK_STAGE", "PSTACK_RESULT", "PSTACK_SUBAGENT_MODEL", "PSTACK_SUBAGENT_ID", "PSTACK_DEPTH", "PSTACK_READONLY_HELPER", "PSTACK_ROLE", "PSTACK_STORY", "PSTACK_FORCE_MODEL", "PSTACK_FORCE_THINKING"]) {
		delete process.env[name];
	}
}

/** Call from after. */
export function removeDirs(): void {
	rmSync(base, { recursive: true, force: true });
}

export interface Calls {
	commands: { command: string; cwd: string; timeoutMs: number }[];
	exec: { file: string; args: string[]; cwd: string }[];
	prs: OpenPrOptions[];
	notes: string[];
}

export interface SetupOptions {
	hasUI?: boolean;
	/** Replaces the default fakes. */
	deps?: Partial<PstackDeps>;
	/** The manager to give pstack; a session that adopts a core uses the core's instead. */
	manager?: FakeManager;
	/** The session's model as provider/id. */
	model?: string;
	/** Replaces methods of the fake UI. */
	ui?: Record<string, unknown>;
}

export function setup(models = ALL_MODELS, testResult: CommandResult = { code: 0, output: "ok", timedOut: false }, options: SetupOptions = {}) {
	const fake = fakePi();
	const manager = options.manager ?? new FakeManager();
	const calls: Calls = { commands: [], exec: [], prs: [], notes: [] };
	const deps: Partial<PstackDeps> = {
		manager,
		home: dirs.home,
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
			// A clean worktree with one commit beyond its base.
			return { stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "" };
		},
		createWorktree: async () => ({ branch: "pstack/s1-a1", dir: dirs.wt }),
		fetchPrState: async () => undefined,
		// No container engine is ever asked: the session stays on the host.
		chooseSandbox: async (o) => ({ sandbox: new PlainSandbox(o.deps), status: "not isolated: no container engine answered" }),
		...options.deps,
	};
	pstack(fake.pi, deps);
	const ctx = {
		cwd: dirs.repo,
		hasUI: options.hasUI ?? true,
		ui: {
			notify: (message: string) => calls.notes.push(message),
			confirm: async () => true,
			editor: async (_title: string, text?: string) => text,
			select: async () => undefined,
			input: async () => undefined,
			setWidget: () => {},
			...options.ui,
		},
		modelRegistry: {
			getAvailable: () => models.map((ref) => ({ provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1) })),
		},
		model: options.model ? { provider: options.model.split("/")[0], id: options.model.slice(options.model.indexOf("/") + 1) } : undefined,
		thinkingLevel: "off",
		sessionManager: { getEntries: () => [] },
	};
	const tool = (name: string, params: Record<string, unknown>) =>
		fake.tools.get(name).execute("call", params, undefined, undefined, ctx).then((r: { content: { text: string }[] }) => r.content[0].text);
	const command = (name: string, args: string) => fake.commands.get(name).handler(args, ctx);
	return { ...fake, manager, calls, ctx, tool, command, start: () => fake.emit("session_start", { reason: "startup" }, ctx) };
}

export const story = (over: Partial<StoryState>): StoryState => ({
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

export function saveSmall(over: Partial<StoryState>, epic: Partial<EpicState> = {}): EpicState {
	const state: EpicState = { ...startEpic("Version endpoint", "small", Date.UTC(2026, 11, 12), DEFAULT_STEPS), phase: "running", approved: true, ...epic };
	state.stories = { s1: story(over) };
	saveEpic(dirs.repo, state);
	return state;
}

export const readState = (slug: string): EpicState => JSON.parse(readFileSync(join(epicDir(dirs.repo, slug), "state.json"), "utf8"));

