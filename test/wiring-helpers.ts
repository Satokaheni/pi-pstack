// Shared by the wiring tests: a fake Pi, a manager that starts no process, temp repositories and the extension set up with fakes.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerConfig, ContainerSandbox } from "../extensions/pstack/container.ts";
import type { ExecLike, StreamExecLike } from "../extensions/pstack/engine.ts";
import { startEpic, type EpicState, type StoryState } from "../extensions/pstack/epic.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import pstack, { type PstackDeps } from "../extensions/pstack/index.ts";
import type { CommandResult, OpenPrOptions } from "../extensions/pstack/mechanics.ts";
import { WEB_TOOLS } from "../extensions/pstack/research.ts";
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
	// As Pi 1.10 starts: grep, find and ls are there, but off.
	const builtIn = ["read", "bash", "edit", "write", "grep", "find", "ls"];
	let active = ["read", "bash", "edit", "write"];
	/** Runs the next turn with these tools on. Unlike setActiveTools, Pi does not start the turn after from them. */
	const declare = (names: string[]): void => {
		// Pi drops a name that it has no tool for.
		active = [...new Set(names)].filter((name) => builtIn.includes(name) || tools.has(name) || extraTools.includes(name));
	};
	/** Tools of other extensions: getAllTools() names them beside the registered ones. Empty it for a Pi without the web package. */
	const extraTools: string[] = [...WEB_TOOLS];
	/** What the extension emitted on pi.events, in order. */
	const emitted: { event: string; data: unknown }[] = [];
	const api: Record<string, unknown> = {
		events: { emit: (event: string, data: unknown) => emitted.push({ event, data }), on: () => () => {} },
		registerTool: (tool: { name: string; defaultActive?: boolean }) => {
			tools.set(tool.name, tool);
			if (tool.defaultActive !== false && !active.includes(tool.name)) active.push(tool.name);
		},
		registerCommand: (name: string, options: unknown) => commands.set(name, options),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		getActiveTools: () => [...active],
		getAllTools: () => [...tools.keys(), ...extraTools].map((name) => ({ name })),
		setActiveTools: (names: string[]) => {
			declare(names);
			activeCalls.push([...active]);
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
	return { pi: pi as never, api, tools, commands, emit, activeCalls, messages, nextMessage, active: () => active, declare, log, emitted, extraTools };
}

export type FakePi = ReturnType<typeof fakePi>;

type Switch = {
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
	on(event: string, handler: () => void): void;
	registerTool(tool: { name: string }): void;
};

/** What pi-web-access does on a model that takes new tools mid-conversation: its tools off, only its loader on. */
export function webLoaderOnly(fake: FakePi["pi"]): void {
	const pi = fake as Switch;
	for (const name of [...WEB_TOOLS, "web_enable"]) pi.registerTool({ name });
	const loader = () => pi.setActiveTools([...new Set([...pi.getActiveTools(), "web_enable"])]);
	pi.on("session_start", () => {
		pi.setActiveTools(pi.getActiveTools().filter((name) => !(WEB_TOOLS as readonly string[]).includes(name)));
		loader();
	});
	pi.on("before_agent_start", loader);
}

/**
 * The tools a run's request declares, as Pi picks them: a handler's edit of selectedTools, else the active set. The event
 * names the tools of the last setActiveTools, which need not be those of the last request.
 */
export async function requestTools(w: Pick<FakePi, "active" | "activeCalls" | "declare" | "emit">, ctx: unknown): Promise<string[]> {
	const start = w.activeCalls.at(-1) ?? w.active();
	const event = { systemPromptOptions: { sections: {}, selectedTools: [...start] } };
	await w.emit("before_agent_start", event, ctx);
	const { selectedTools } = event.systemPromptOptions;
	if (selectedTools.join() !== start.join()) w.declare(selectedTools);
	return [...w.active()].sort();
}

/** Starts no process: each run waits until the test finishes it. Tells the journal as the real manager does. */
export class FakeManager extends SubagentManager {
	readonly started: SpawnOptions[] = [];
	private readonly resolvers = new Map<string, (run: SubagentRun) => void>();
	private readonly options = new Map<string, SpawnOptions>();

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
			branch: options.worktree?.branch,
			worktree: options.worktree?.dir,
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
			sandboxRunId: options.record?.sandboxRunId,
			origin: options.record?.origin,
			done: new Promise((resolve) => this.resolvers.set(id, resolve)),
		};
		// A continue replaces the finished row of its id, as the real manager does.
		const earlier = this.runs.findIndex((r) => r.id === id);
		if (earlier >= 0) this.runs.splice(earlier, 1);
		this.runs.push(run);
		this.options.set(id, options);
		this.tell(options, (journal) => journal.started(run, options));
		return run;
	}

	private ended(run: SubagentRun): void {
		run.endedAt = Date.now();
		const options = this.options.get(run.id);
		if (options) this.tell(options, (journal) => journal.ended(run));
		this.resolvers.get(run.id)?.(run);
	}

	finish(id: string, result: unknown): void {
		const run = this.runs.find((r) => r.id === id) as SubagentRun;
		run.status = "done";
		run.endReason = "done";
		run.result = result;
		run.output = "done";
		this.ended(run);
	}

	override stopAll(reason: "stopped" | "quit" = "stopped"): void {
		for (const run of this.running()) this.stop(run.id, reason);
	}

	override stop(id: string, reason: "stopped" | "quit" = "stopped"): boolean {
		const run = this.runs.find((r) => r.id === id);
		if (!run || run.status !== "running") return false;
		run.status = "stopped";
		run.endReason = reason;
		this.ended(run);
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
	for (const name of ["PSTACK_STAGE", "PSTACK_RESULT", "PSTACK_SUBAGENT_MODEL", "PSTACK_SUBAGENT_ID", "PSTACK_DEPTH", "PSTACK_READONLY_HELPER", "PSTACK_HELPER_TYPE", "PSTACK_ROLE", "PSTACK_STORY", "PSTACK_FORCE_MODEL", "PSTACK_FORCE_THINKING"]) {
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
	/** Another extension that Pi loads before pstack. */
	before?: (pi: FakePi["pi"]) => void;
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
	options.before?.(fake.pi);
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
		// Pi's local bash names the session in PI_SESSION_ID.
		sessionManager: { getEntries: () => [], getSessionId: () => "test-session", getSessionFile: () => undefined },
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


export const CONTAINER = "pstack-0123456789ab-42";

/** One command the fake engine ran in the container: its argv (past run-agent.sh and its run id), -w folder and -e names. */
export interface ContainerCall {
	command: string[];
	/** The run id run-agent.sh was given, when it ran through it. */
	runId?: string;
	dir: string;
	envNames: string[];
	/** The values the engine client got for those names, from its own environment. */
	env?: Record<string, string>;
}

/** What a streamed command does: writes, then exits with a code; "hang" runs until it is stopped. */
export type StreamReply = { stdout?: string; stderr?: string; code: number | null } | "hang";

/**
 * A ContainerSandbox over a fake engine. /src is `mainRoot` on the host, read for real (node runs the listing script on
 * it); /work is `volume`. rg --files answers from `rg`; bash and grep's rg from `stream`; `hang` makes any command run
 * until it is stopped. `alive` false fails every engine call as a down engine does. Every engine call is in `calls`,
 * every command in the container in `commands`.
 */
export function fakeContainer(o: {
	mainRoot: string;
	/** A linked worktree session's checkout: /session. */
	session?: string;
	volume?: Record<string, string | Buffer>;
	rg?: (call: ContainerCall) => { code: number | null; stdout: string; stderr?: string };
	stream?: (call: ContainerCall) => StreamReply;
	alive?: () => boolean;
	hang?: (call: ContainerCall) => boolean;
}) {
	const calls: string[][] = [];
	const commands: ContainerCall[] = [];
	const volume = o.volume ?? {};
	const parse = (args: string[], env?: Record<string, string>): ContainerCall => {
		const at = args.indexOf(CONTAINER);
		const envNames = args.slice(0, at).flatMap((a, i, all) => (all[i - 1] === "-e" ? [a] : []));
		const command = args.slice(at + 1);
		const wrapped = command[0] === "/opt/pstack/sandbox/run-agent.sh";
		return { command: wrapped ? command.slice(2) : command, runId: wrapped ? command[1] : undefined, dir: args[args.indexOf("-w") + 1], envNames, env };
	};
	const onHost = (p: string): string | undefined => (p === "/src" || p.startsWith("/src/") ? join(o.mainRoot, ...p.slice(4).split("/").filter(Boolean)) : undefined);
	const kind = (p: string): "file" | "dir" | undefined => {
		const host = onHost(p);
		if (host) return existsSync(host) ? (statSync(host).isDirectory() ? "dir" : "file") : undefined;
		if (Object.hasOwn(volume, p)) return "file";
		return Object.keys(volume).some((k) => k.startsWith(`${p}/`)) ? "dir" : undefined;
	};
	const bytes = (p: string): Buffer => {
		const host = onHost(p);
		return host ? readFileSync(host) : Buffer.from(volume[p]);
	};
	const answer = (call: ContainerCall): { code: number | null; stdout: string; stderr?: string } => {
		const [cmd, ...rest] = call.command;
		const target = rest.at(-1) as string;
		if (cmd === "test") return { code: kind(target) && (rest[0] !== "-d" || kind(target) === "dir") ? 0 : 1, stdout: "" };
		if (cmd === "base64") return kind(target) === "file" ? { code: 0, stdout: bytes(target).toString("base64") } : { code: 1, stdout: "", stderr: `base64: ${target}: No such file or directory\n` };
		if (cmd === "stat") return kind(target) ? { code: 0, stdout: kind(target) === "dir" ? "directory\n" : "regular file\n" } : { code: 1, stdout: "", stderr: "stat: cannot statx\n" };
		if (cmd === "node") {
			// node -e <script> -- <path> <limit>
			const out = spawnSync(process.execPath, [rest[0], rest[1], rest[2], onHost(rest[3]) ?? rest[3], ...rest.slice(4)], { encoding: "utf8" });
			return { code: out.status, stdout: out.stdout, stderr: out.stderr };
		}
		if (cmd === "rg" && o.rg) return o.rg(call);
		return { code: 127, stdout: "", stderr: `${cmd}: not found\n` };
	};
	const run: ExecLike = async (_file, args, _timeoutMs, opts) => {
		calls.push(args);
		// A down engine fails every call with exit 1, the inspect included.
		if (!(o.alive?.() ?? true)) return { code: 1, stdout: "", stderr: "error during connect: the engine is gone\n" };
		if (args[1] === "inspect") return { code: 0, stdout: "true\n" };
		if (args[0] === "exec" && args[1] === CONTAINER) return { code: 0, stdout: "" };
		const call = parse(args, opts?.env);
		commands.push(call);
		return answer(call);
	};
	const stream: StreamExecLike = async (_file, args, opts) => {
		calls.push(args);
		const call = parse(args, opts.env);
		commands.push(call);
		if (!(o.alive?.() ?? true)) {
			(opts.onStderr ?? opts.onData)(Buffer.from("error during connect: the engine is gone\n"));
			return { code: 1 };
		}
		const [cmd] = call.command;
		const fileTool = ["test", "base64", "stat", "node"].includes(cmd) || (cmd === "rg" && call.command.includes("--files"));
		const reply: StreamReply = o.hang?.(call) ? "hang" : fileTool ? answer(call) : (o.stream?.(call) ?? { code: 0 });
		if (reply === "hang") {
			await new Promise<void>((resolve) => (opts.signal?.aborted ? resolve() : opts.signal?.addEventListener("abort", () => resolve(), { once: true })));
			return { code: null };
		}
		if (reply.stdout) opts.onData(Buffer.from(reply.stdout));
		if (reply.stderr) (opts.onStderr ?? opts.onData)(Buffer.from(reply.stderr));
		return { code: reply.code };
	};
	const config: ContainerConfig = {
		engine: "docker",
		enginePath: "/usr/bin/docker",
		image: "pstack-agent:abc",
		name: CONTAINER,
		repoHash: "0123456789ab",
		mainRoot: o.mainRoot,
		session: o.session,
		outbox: join(o.mainRoot, "..", "outbox"),
		briefs: join(o.mainRoot, "..", "briefs"),
		readOnly: [],
		keys: { ANTHROPIC_API_KEY: "sk-ant-secret-value" },
		outside: [],
	};
	const sandbox = new ContainerSandbox(config, run, Date.now, join(o.mainRoot, ".."), undefined, stream);
	return { sandbox, calls, commands };
}
