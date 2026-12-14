import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as path from "node:path";
import { assertTrustedRepo, emptyGhConfigDir, trustedEnv, trustedGitArgs, withHooksDir, withoutCredentials } from "./credentials.ts";
import { runCommand, runTool } from "./mechanics.ts";
import { type PiLaunch, PlainSandbox, type Sandbox } from "./sandbox.ts";

export type RunStatus = "running" | "done" | "failed" | "stopped";
/** A pull request's state on GitHub, as `gh pr view` last reported it. */
export type PrState = "open" | "draft" | "closed" | "merged";

export interface StepReport {
	text: string;
	index?: number;
	total?: number;
	playbook?: string;
}

export interface SubagentRun {
	id: string;
	label: string;
	agent: string;
	cwd: string;
	model?: string;
	thinking?: string;
	modelNote?: string;
	branch?: string;
	worktree?: string;
	background: boolean;
	status: RunStatus;
	startedAt: number;
	endedAt?: number;
	step?: StepReport;
	activity?: string;
	prUrl?: string;
	prState?: PrState;
	cost: number;
	turns: number;
	output: string;
	error?: string;
	stderr: string;
	/** The role, story and step id (or the duck's stage) of a role run (`task` with `role`). */
	role?: string;
	story?: string;
	stage?: string;
	/** The arguments of the run's last successful `submit_result` call. */
	result?: unknown;
	done: Promise<SubagentRun>;
}

export interface SpawnOptions {
	label: string;
	agent: string;
	prompt: string;
	cwd: string;
	model?: string;
	thinking?: string;
	modelNote?: string;
	readonly: boolean;
	background: boolean;
	agentPrompt?: string;
	worktree?: { branch: string; dir: string };
	depth: number;
	/** Extra environment for the subagent process. */
	env?: Record<string, string>;
	role?: string;
	story?: string;
	stage?: string;
	/** Where the run's Pi starts and stops. Defaults to the host (PlainSandbox). */
	sandbox?: Sandbox;
}

export interface AssistantUsage {
	provider: string;
	model: string;
	usage: unknown;
	note: string;
}

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

function lastPrUrl(text: string): string | undefined {
	return text.match(PR_URL)?.at(-1);
}

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "task"
	);
}

/** The extension's own git: no hooks, no fsmonitor, and not in a repo whose local config could run a command. */
function git(args: string[], cwd: string): string {
	return withHooksDir((hooks) => {
		assertTrustedRepo(cwd, hooks);
		return execFileSync("git", trustedGitArgs(args, hooks), { cwd, env: trustedEnv(hooks), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	});
}

export function createWorktree(cwd: string, label: string, id: string, base?: string): { branch: string; dir: string } {
	const root = git(["rev-parse", "--show-toplevel"], cwd);
	const name = `${slugify(label)}-${id}`;
	const branch = `pstack/${name}`;
	const dir = path.join(path.dirname(root), `${path.basename(root)}-pstack`, name);
	git(["worktree", "add", "-b", branch, dir, base ?? "HEAD"], root);
	return { branch, dir };
}

/**
 * A subagent's environment. It has no GitHub credentials. A role run's helpers run on the
 * role's own model: PSTACK_FORCE_MODEL passes down to every task it and its helpers start.
 */
export function childEnv(id: string, options: SpawnOptions, base: NodeJS.ProcessEnv, ghConfigDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...base,
		// A role run's helpers are not role runs: only `env` sets these.
		PSTACK_ROLE: undefined,
		PSTACK_STAGE: undefined,
		PSTACK_RESULT: undefined,
		PSTACK_STORY: undefined,
		PSTACK_READONLY_HELPER: undefined,
		...(options.role ? { PSTACK_FORCE_MODEL: options.model ?? "", PSTACK_FORCE_THINKING: options.thinking ?? "" } : {}),
		...options.env,
		PSTACK_SUBAGENT_ID: id,
		PSTACK_SUBAGENT_LABEL: options.label,
		PSTACK_DEPTH: String(options.depth + 1),
	};
	for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
	return withoutCredentials(env, ghConfigDir);
}

let hostSandbox: Sandbox | undefined;
/** The sandbox of a run that names none. */
const plainSandbox = (): Sandbox => (hostSandbox ??= new PlainSandbox({ runCommand, exec: runTool, createWorktree: async (...args) => createWorktree(...args) }));

/** Where a run's Pi starts. Inside the container a run starts natively there: the container is the boundary already. */
export function sandboxFor(options: SpawnOptions, env: NodeJS.ProcessEnv = process.env): Sandbox {
	if (env.PSTACK_IN_SANDBOX === "1") return plainSandbox();
	return options.sandbox ?? plainSandbox();
}

function describeTool(name: string, args: Record<string, unknown>): string {
	const file = (args.path ?? args.file_path) as string | undefined;
	switch (name) {
		case "bash": {
			const command = String(args.command ?? "").split("\n")[0];
			return `$ ${command}`;
		}
		case "read":
		case "edit":
		case "write":
			return file ? `${name} ${path.basename(file)}` : name;
		case "grep":
		case "find":
			return `${name} ${String(args.pattern ?? "")}`;
		case "task":
			return `delegating: ${String(args.description ?? "")}`;
		default:
			return name;
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Reads one subagent's JSON event stream (`pi --mode json`) into its run. */
export class RunEvents {
	/** The stop reason of the last assistant message. */
	stopReason: string | undefined;
	private readonly pendingBash = new Map<string, string>();
	private readonly pendingResults = new Map<string, unknown>();

	constructor(
		private readonly run: SubagentRun,
		private readonly changed: () => void,
		private readonly onUsage: (usage: AssistantUsage) => void,
		private readonly label: string,
	) {}

	handle(line: string): void {
		if (!line.trim()) return;
		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		switch (event.type) {
			case "tool_execution_start": {
				const args = (event.args ?? {}) as Record<string, unknown>;
				if (event.toolName === "report_step") {
					const text = String(args.step ?? "").trim();
					if (text) {
						this.run.step = {
							text,
							index: typeof args.index === "number" ? args.index : undefined,
							total: typeof args.total === "number" ? args.total : undefined,
							playbook: typeof args.playbook === "string" ? args.playbook : this.run.step?.playbook,
						};
					}
					if (typeof args.pr_url === "string" && lastPrUrl(args.pr_url)) this.run.prUrl = lastPrUrl(args.pr_url);
				} else if (event.toolName === "submit_result") {
					this.pendingResults.set(event.toolCallId, args);
					this.run.activity = "submitting its result";
				} else {
					this.run.activity = describeTool(event.toolName, args);
					if (event.toolName === "bash") this.pendingBash.set(event.toolCallId, String(args.command ?? ""));
				}
				this.changed();
				break;
			}
			case "tool_execution_end": {
				// A call Pi rejected (arguments that fail the stage schema) is not a result.
				if (this.pendingResults.has(event.toolCallId) && !event.isError) this.run.result = this.pendingResults.get(event.toolCallId);
				this.pendingResults.delete(event.toolCallId);
				const command = this.pendingBash.get(event.toolCallId);
				this.pendingBash.delete(event.toolCallId);
				if (command && /\bgh\s+pr\s+create\b/.test(command) && !event.isError) {
					const url = lastPrUrl(textOf(event.result?.content));
					if (url) {
						this.run.prUrl = url;
						this.changed();
					}
				}
				break;
			}
			case "message_end": {
				const message = event.message;
				if (message?.role !== "assistant") break;
				this.run.turns++;
				this.run.cost += message.usage?.cost?.total ?? 0;
				this.stopReason = message.stopReason;
				if (message.errorMessage) this.run.error = message.errorMessage;
				const text = textOf(message.content).trim();
				if (text) this.run.output = text;
				if (message.usage && message.provider && message.model) {
					this.onUsage({ provider: message.provider, model: message.model, usage: message.usage, note: this.label });
				}
				this.changed();
				break;
			}
		}
	}
}

export class SubagentManager {
	readonly runs: SubagentRun[] = [];
	/** Live runs; `child` is unset while the sandbox is still launching. */
	private readonly processes = new Map<string, { child?: ChildProcess; sandbox: Sandbox }>();
	private readonly stopped = new Set<string>();
	private readonly listeners = new Set<() => void>();
	private nextId = 1;

	constructor(private readonly onUsage: (usage: AssistantUsage) => void) {}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}

	reserveId(): string {
		return `a${this.nextId++}`;
	}

	get(id: string): SubagentRun | undefined {
		return this.runs.find((run) => run.id === id || run.label === id);
	}

	running(): SubagentRun[] {
		return this.runs.filter((run) => run.status === "running");
	}

	/** Record a PR's state on every run that links to it. */
	setPrState(url: string, state: PrState): void {
		let changed = false;
		for (const run of this.runs) {
			if (run.prUrl === url && run.prState !== state) {
				run.prState = state;
				changed = true;
			}
		}
		if (changed) this.changed();
	}

	clearFinished(): void {
		const keep = this.runs.filter((run) => run.status === "running");
		this.runs.splice(0, this.runs.length, ...keep);
		this.changed();
	}

	start(id: string, options: SpawnOptions): SubagentRun {
		const sandbox = sandboxFor(options);
		const cwd = options.worktree?.dir ?? options.cwd;
		const files: Record<string, string> = { "task.md": options.prompt };
		if (options.agentPrompt) files["agent.md"] = options.agentPrompt;
		const env = childEnv(id, options, process.env, emptyGhConfigDir());

		let resolveDone!: (run: SubagentRun) => void;
		const run: SubagentRun = {
			id,
			label: options.label,
			agent: options.agent,
			cwd,
			model: options.model,
			thinking: options.thinking,
			modelNote: options.modelNote,
			branch: options.worktree?.branch,
			worktree: options.worktree?.dir,
			background: options.background,
			status: "running",
			startedAt: Date.now(),
			cost: 0,
			turns: 0,
			output: "",
			stderr: "",
			role: options.role,
			story: options.story,
			stage: options.stage,
			done: new Promise((resolve) => {
				resolveDone = resolve;
			}),
		};
		this.runs.push(run);
		this.processes.set(id, { sandbox });
		const end = (status: RunStatus, error?: unknown) => {
			if (error !== undefined) run.error = (error as Error).message;
			this.processes.delete(id);
			run.endedAt = Date.now();
			run.status = this.stopped.has(id) ? "stopped" : status;
			// Called from the launch below, where a listener's throw would be an unhandled rejection.
			try {
				this.changed();
			} catch (error) {
				console.error("pstack: a run listener failed:", error);
			}
			resolveDone(run);
		};

		// A container launch starts the container first, so the process spawns once the launch resolves.
		void (async () => {
			let launch: PiLaunch;
			try {
				launch = await sandbox.launchPi(id, files, cwd, env, (paths) => {
					const args = ["--mode", "json", "-p", "--no-session"];
					if (options.model) args.push("--model", options.model);
					if (options.thinking) args.push("--thinking", options.thinking);
					if (options.readonly) args.push("--tools", "-edit,-write");
					if (paths["agent.md"]) args.push("--append-system-prompt", paths["agent.md"]);
					args.push(`@${paths["task.md"]}`, "Carry out the task in the attached file. Your final message is your report to the agent that delegated it.");
					return args;
				});
			} catch (error) {
				return end("failed", error);
			}
			// Stopped while launching: nothing was started, so nothing is spawned.
			if (this.stopped.has(id)) {
				launch.cleanup();
				return end("stopped");
			}
			try {
				this.spawnRun(id, run, sandbox, launch, options.label, resolveDone);
			} catch (error) {
				launch.cleanup();
				end("failed", error);
			}
		})();

		this.changed();
		return run;
	}

	private spawnRun(id: string, run: SubagentRun, sandbox: Sandbox, launch: PiLaunch, label: string, resolveDone: (run: SubagentRun) => void): void {
		const child = spawn(launch.command, launch.args, {
			cwd: launch.cwd,
			shell: false,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: launch.env,
		});
		this.processes.set(id, { child, sandbox });

		let buffer = "";
		const events = new RunEvents(run, () => this.changed(), this.onUsage, label);

		child.stdout?.on("data", (chunk: Buffer) => {
			const lines = chunk.toString().split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const line of lines) events.handle(line);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			run.stderr = (run.stderr + chunk.toString()).slice(-8000);
		});

		const finish = (code: number | null, spawnError?: Error) => {
			if (run.status !== "running") return;
			if (buffer.trim()) events.handle(buffer);
			this.processes.delete(id);
			run.endedAt = Date.now();
			if (this.stopped.has(id)) run.status = "stopped";
			else if (spawnError || code !== 0 || events.stopReason === "error" || events.stopReason === "aborted") {
				run.status = "failed";
				run.error ??= spawnError?.message ?? (run.stderr.trim().split("\n").at(-1) || `exit code ${code}`);
			} else run.status = "done";
			if (!run.prUrl && run.status === "done") run.prUrl = lastPrUrl(run.output);
			launch.cleanup();
			this.changed();
			resolveDone(run);
		};
		child.on("error", (error) => finish(null, error));
		child.on("close", (code) => finish(code));
	}

	stop(id: string): boolean {
		const live = this.processes.get(id);
		if (!live) return false;
		const { child, sandbox } = live;
		// Still launching: the launch sees the stop and spawns nothing.
		if (!child) {
			this.stopped.add(id);
			return true;
		}
		if (!child.pid) return false;
		this.stopped.add(id);
		void sandbox.stopRun(id, child.pid, () => child.exitCode !== null || child.signalCode !== null);
		return true;
	}

	stopAll(): void {
		for (const id of [...this.processes.keys()]) this.stop(id);
	}
}
