import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { assertTrustedRepo, emptyGhConfigDir, trustedEnv, trustedGitArgs, withHooksDir, withoutCredentials } from "./credentials.ts";
import { type Estimate, estimateFrom } from "./estimate.ts";
import { DEFAULT_LIMITS, limitReached, limitsEnv, type SubagentLimits } from "./guards.ts";
import { withLock, writeJsonAtomic } from "./owners.ts";
import type { RunKind } from "./runs.ts";
import type { PiLaunch, Sandbox } from "./sandbox.ts";

export type RunStatus = "running" | "done" | "failed" | "stopped";
/** Why a run ended: its status, except that a run stopped because Pi quit says "quit". */
export type EndReason = "done" | "failed" | "stopped" | "quit";
/** The least time between two activity calls to the journal for one run. */
const ACTIVITY_EVERY_MS = 15_000;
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
	/** What the agent said is left of its whole task, oldest first. */
	estimates?: Estimate[];
	/** When its last turn's message ended. */
	turnAt?: number;
	/** Milliseconds of each turn so far. */
	turnMs?: number[];
	/** The turns it is stopped at; 0 for no limit. */
	turnLimit?: number;
	/** The epic it works for. */
	epic?: string;
	/** It carries on an earlier run, so its time is not that of a whole one. */
	continued?: boolean;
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
	/** An in-place run's id in the container's volume: its tree is /work/runs/<sandboxRunId>. */
	sandboxRunId?: string;
	/** The main conversation's Pi session id, for a run it started. */
	origin?: string;
	/** The last assistant message stopped at the model's output limit, so the output may be incomplete. */
	cutShort?: boolean;
	/** Set when the run ends. */
	endReason?: EndReason;
	/** pstack stopped the run at its turn or cost limit: it failed, and `error` says at which. */
	limited?: boolean;
	/** The run restarts at its next safe break to pick up new skills and agent files; cleared once it has. */
	refreshPending?: boolean;
	done: Promise<SubagentRun>;
}

/** What the run's record says beyond the run itself: set by whoever starts it, passed through to the journal. */
export interface SpawnRecord {
	kind: RunKind;
	/** The main conversation's Pi session id, for an `own` run. */
	origin?: string;
	epic?: string;
	story?: string;
	stage?: string;
	/** A container in-place run's id in the volume; the run carries it from the start. */
	sandboxRunId?: string;
	sandboxStart?: string;
	/** The host checkout a container in-place run's changes apply to. */
	checkout?: string;
}

/** Told about each run that saves its session, so its record can follow it. A throw is logged and the run goes on. */
export interface RunJournal {
	started(run: SubagentRun, options: SpawnOptions): void;
	/** At most once per ACTIVITY_EVERY_MS for each run, from its first tool on. */
	activity(run: SubagentRun): void;
	ended(run: SubagentRun): void;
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
	/** Where the run's Pi starts and stops. Required, so no caller falls back to the host by leaving it out. */
	sandbox: Sandbox;
	/** Where the run's Pi saves its session (`--session`), as that Pi sees it. Unset only for a helper a subagent starts: `--no-session`. */
	sessionFile?: string;
	/** Continues the run saved in `sessionFile` under the same id: this note is its only prompt, and no task.md is sent. */
	continueNote?: string;
	/** Reads the agent or role prompt again from disk. */
	agentSource?: () => string | undefined;
	record?: SpawnRecord;
}

/** Why a run may not be launched again now, under the isolation policy as it is: undefined when it may. */
export type RelaunchCheck = (run: SubagentRun, sandbox: Sandbox) => string | undefined;

/** A refresh's note, and the policy check its relaunch must still pass. */
interface Refresh {
	note: string;
	canRelaunch?: RelaunchCheck;
}

export interface AssistantUsage {
	provider: string;
	model: string;
	usage: unknown;
	note: string;
}

/** A continue note longer than this goes to Pi as a file, not as an argument. */
const NOTE_FILE_OVER = 4000;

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
		PSTACK_HELPER_TYPE: undefined,
		...(options.role ? { PSTACK_FORCE_MODEL: options.model ?? "", PSTACK_FORCE_THINKING: options.thinking ?? "" } : {}),
		...options.env,
		PSTACK_SUBAGENT_ID: id,
		PSTACK_SUBAGENT_LABEL: options.label,
		PSTACK_DEPTH: String(options.depth + 1),
	};
	for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
	return withoutCredentials(env, ghConfigDir);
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
		/** At each turn's end. `withTools`: the turn ran tools, so Pi has saved their results and the run goes on. */
		private readonly onTurnEnd?: (withTools: boolean) => void,
		/** False for a run that cannot open a pull request: a link it names is one it read about. */
		private readonly opensPrs = true,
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
					const estimate = estimateFrom(args, this.run.turns, Date.now(), this.run.estimates?.at(-1));
					if (estimate) this.run.estimates = [...(this.run.estimates ?? []), estimate];
					if (this.opensPrs && typeof args.pr_url === "string" && lastPrUrl(args.pr_url)) this.run.prUrl = lastPrUrl(args.pr_url);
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
				const ended = Date.now();
				this.run.turnMs = [...(this.run.turnMs ?? []), ended - (this.run.turnAt ?? this.run.startedAt)];
				this.run.turnAt = ended;
				this.run.cost += message.usage?.cost?.total ?? 0;
				this.stopReason = message.stopReason;
				this.run.cutShort = message.stopReason === "length";
				if (message.errorMessage) this.run.error = message.errorMessage;
				const text = textOf(message.content).trim();
				if (text) this.run.output = text;
				if (message.usage && message.provider && message.model) {
					this.onUsage({ provider: message.provider, model: message.model, usage: message.usage, note: this.label });
				}
				this.changed();
				break;
			}
			case "turn_end":
				this.onTurnEnd?.(Array.isArray(event.toolResults) && event.toolResults.length > 0);
				break;
		}
	}
}

export class SubagentManager {
	readonly runs: SubagentRun[] = [];
	/** Live runs, with what launched them so a refresh can launch them again; `child` is unset while the sandbox is still launching. */
	private readonly processes = new Map<string, { child?: ChildProcess; sandbox: Sandbox; options: SpawnOptions; env: NodeJS.ProcessEnv }>();
	/** Runs asked to stop, and why: an explicit stop, or Pi quitting. */
	private readonly stopped = new Map<string, "stopped" | "quit">();
	/** Runs marked by refreshAll, with the note they continue with and the policy check, until their next safe break. */
	private readonly refreshNotes = new Map<string, Refresh>();
	/** Runs stopped at a safe break to be launched again: the refresh, and the sandbox's stop, which the relaunch waits for. */
	private readonly refreshing = new Map<string, Refresh & { stopping: Promise<void> }>();
	/** Each live run's limits. They hold for the whole run, across its refreshes. */
	private readonly runLimits = new Map<string, SubagentLimits>();
	/** When the journal last heard of each run's activity. */
	private readonly lastActivity = new Map<string, number>();
	private readonly listeners = new Set<() => void>();
	/** The next id this manager hands out, and the floor for the shared counter. */
	private nextId = 1;
	private readonly idRoot: string | undefined;
	private readonly now: () => number;
	private readonly limits: () => SubagentLimits;

	/**
	 * `idRoot`: the main checkout whose `.pi/pstack/next-id` every window on it reserves ids from, so no two hand out one
	 * id. Without it (a subagent's own helpers) ids are this manager's alone. `now` is the activity throttle's clock.
	 * `limits` is asked at each start, so a changed setting applies to the next run.
	 */
	constructor(
		private readonly onUsage: (usage: AssistantUsage) => void,
		protected journal?: RunJournal,
		options: { idRoot?: string; now?: () => number; limits?: () => SubagentLimits } = {},
	) {
		this.idRoot = options.idRoot;
		this.now = options.now ?? Date.now;
		this.limits = options.limits ?? (() => DEFAULT_LIMITS);
	}

	/** The journal that keeps each saved run's record, for a manager made before it (one a caller passed in). */
	useJournal(journal: RunJournal | undefined): void {
		this.journal = journal;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}

	reserveId(): string {
		const idRoot = this.idRoot;
		if (idRoot === undefined) return `a${this.nextId++}`;
		const file = path.join(idRoot, ".pi", "pstack", "next-id");
		const n = withLock(idRoot, () => {
			let shared = 1;
			try {
				const value = JSON.parse(readFileSync(file, "utf8"));
				if (Number.isSafeInteger(value) && value > 0) shared = value;
			} catch {
				// No counter yet, or an unreadable one: the floor below still keeps ids past every recorded run.
			}
			const next = Math.max(shared, this.nextId);
			writeJsonAtomic(file, next + 1);
			return next;
		});
		this.nextId = n + 1;
		return `a${n}`;
	}

	/** Moves the counter past the largest `a<n>` in `ids` (the recorded runs), never back. */
	seedIds(ids: string[]): void {
		for (const id of ids) {
			const n = /^a(\d+)$/.exec(id)?.[1];
			if (n !== undefined) this.nextId = Math.max(this.nextId, Number(n) + 1);
		}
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

	/** Calls the journal for a run that saves its session. A journal that throws is logged; the run goes on. */
	protected tell(options: SpawnOptions, call: (journal: RunJournal) => void): void {
		if (!this.journal || !options.sessionFile) return;
		try {
			call(this.journal);
		} catch (error) {
			console.error("pstack: the run journal failed:", error);
		}
	}

	/** Tells the journal of the run's activity, at most once per ACTIVITY_EVERY_MS from its first tool on. */
	private noteActivity(run: SubagentRun, options: SpawnOptions): void {
		if (!this.journal || !options.sessionFile) return;
		const at = this.now();
		const last = this.lastActivity.get(run.id);
		if (last !== undefined && at - last < ACTIVITY_EVERY_MS) return;
		// A message before the first tool has nothing to show in a resume offer, so it does not hold the first tool back.
		if (run.activity) this.lastActivity.set(run.id, at);
		this.tell(options, (journal) => journal.activity(run));
	}

	/**
	 * Starts a run, or with `continueNote` continues the one saved in `sessionFile` under the same id. A finished run with
	 * this id (an earlier part of the same run) is replaced, so the id has one row.
	 */
	start(id: string, options: SpawnOptions): SubagentRun {
		if (options.continueNote !== undefined && !options.sessionFile) throw new Error(`run ${id} cannot be continued without its session file`);
		const earlier = this.runs.findIndex((run) => run.id === id);
		if (earlier >= 0 && this.runs[earlier].status === "running") throw new Error(`run ${id} is still running`);
		if (earlier >= 0) this.runs.splice(earlier, 1);
		this.stopped.delete(id);
		this.refreshNotes.delete(id);
		this.refreshing.delete(id);
		this.lastActivity.delete(id);
		const cwd = options.worktree?.dir ?? options.cwd;
		const limits = this.limits();
		const env = { ...childEnv(id, options, process.env, emptyGhConfigDir()), ...limitsEnv(limits) };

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
			epic: options.record?.epic,
			turnLimit: limits.turns,
			...(options.continueNote === undefined ? {} : { continued: true }),
			sandboxRunId: options.record?.sandboxRunId,
			origin: options.record?.origin,
			done: new Promise((resolve) => {
				resolveDone = resolve;
			}),
		};
		this.runs.push(run);
		this.tell(options, (journal) => journal.started(run, options));
		this.runLimits.set(id, limits);
		this.launch(run, options, env, resolveDone, false);
		this.changed();
		return run;
	}

	/** Calls the listeners from a launch or a process event, where a listener's throw would be an unhandled rejection. */
	private changedSafely(): void {
		try {
			this.changed();
		} catch (error) {
			console.error("pstack: a run listener failed:", error);
		}
	}

	/** The run's real end: its status and endReason, and the journal. A refresh stop never comes here. */
	private settle(run: SubagentRun, options: SpawnOptions, status: Exclude<RunStatus, "running">): void {
		const stop = this.stopped.get(run.id);
		run.status = stop ? "stopped" : status;
		run.endReason = stop ?? status;
		if (run.refreshPending) run.refreshPending = false;
		this.refreshNotes.delete(run.id);
		this.refreshing.delete(run.id);
		this.runLimits.delete(run.id);
		this.lastActivity.delete(run.id);
		this.tell(options, (journal) => journal.ended(run));
	}

	/** Ends a run that has no process: its launch failed, or it was stopped before one started. */
	private end(run: SubagentRun, options: SpawnOptions, resolveDone: (run: SubagentRun) => void, status: Exclude<RunStatus, "running">, error?: unknown): void {
		if (error !== undefined) run.error = (error as Error).message;
		this.processes.delete(run.id);
		run.endedAt = Date.now();
		this.settle(run, options, status);
		this.changedSafely();
		resolveDone(run);
	}

	/** Launches the run's Pi through its sandbox. `restart`: again after a refresh stop, continuing its session. */
	private launch(run: SubagentRun, options: SpawnOptions, env: NodeJS.ProcessEnv, resolveDone: (run: SubagentRun) => void, restart: boolean): void {
		const { id } = run;
		const { sandbox } = options;
		this.processes.set(id, { sandbox, options, env });
		// A continued run's task is in its session already.
		const files: Record<string, string> = options.continueNote === undefined ? { "task.md": options.prompt } : {};
		// A long note would pass the limit of one command-line argument (about 32,000 characters on Windows), so it goes as a file too.
		const noteAsFile = options.continueNote !== undefined && options.continueNote.length > NOTE_FILE_OVER;
		if (noteAsFile) files["note.md"] = options.continueNote as string;
		if (options.agentPrompt) files["agent.md"] = options.agentPrompt;
		const failed = (error: unknown) => this.end(run, options, resolveDone, "failed", restart ? restartError(error) : error);

		// A container launch starts the container first, so the process spawns once the launch resolves.
		void (async () => {
			let launch: PiLaunch;
			try {
				launch = await sandbox.launchPi(id, files, run.cwd, env, (paths) => {
					const args = ["--mode", "json", "-p"];
					if (options.sessionFile) args.push("--session", options.sessionFile);
					else args.push("--no-session");
					if (options.model) args.push("--model", options.model);
					if (options.thinking) args.push("--thinking", options.thinking);
					if (options.readonly) args.push("--tools", "-edit,-write");
					if (paths["agent.md"]) args.push("--append-system-prompt", paths["agent.md"]);
					// Pi reads an argument that starts with - as a flag and one that starts with @ as a file.
					if (noteAsFile) args.push(`@${paths["note.md"]}`, "Carry out the follow-up in the attached file. Your final message is your report to the agent that delegated it.");
					else if (options.continueNote !== undefined) args.push(/^[-@]/.test(options.continueNote) ? ` ${options.continueNote}` : options.continueNote);
					else args.push(`@${paths["task.md"]}`, "Carry out the task in the attached file. Your final message is your report to the agent that delegated it.");
					return args;
				});
			} catch (error) {
				return failed(error);
			}
			// Stopped while launching: nothing was started, so nothing is spawned.
			if (this.stopped.has(id)) {
				launch.cleanup();
				return this.end(run, options, resolveDone, "stopped");
			}
			try {
				this.spawnRun(run, options, env, launch, resolveDone);
			} catch (error) {
				launch.cleanup();
				return failed(error);
			}
			if (restart) {
				// Marked again while it restarted: it read its files before that, so it restarts once more.
				if (!this.refreshNotes.has(id)) run.refreshPending = false;
				this.changedSafely();
			}
		})();
	}

	private spawnRun(run: SubagentRun, options: SpawnOptions, env: NodeJS.ProcessEnv, launch: PiLaunch, resolveDone: (run: SubagentRun) => void): void {
		const { id } = run;
		const child = spawn(launch.command, launch.args, {
			cwd: launch.cwd,
			shell: false,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: launch.env,
		});
		this.processes.set(id, { child, sandbox: options.sandbox, options, env });

		let buffer = "";
		// This process's refresh stop was sent; it gave its final reply (a turn without tools that was not cut off).
		let refreshStopSent = false;
		let finalReply = false;
		// The limit the run was stopped at, once that stop was sent.
		let limit: { reached: string; stopping: Promise<void> } | undefined;
		// An agent with its own tool list (a researcher) has no shell to open one with.
		const opensPrs = options.env?.PSTACK_HELPER_TYPE === undefined;
		const events = new RunEvents(
			run,
			() => {
				this.changed();
				this.noteActivity(run, options);
			},
			this.onUsage,
			options.label,
			(withTools) => {
				// A turn that ran tools: Pi has saved their results and will call the model again. A turn without is the last
				// reply, unless it was cut off (aborted, or an error Pi may retry): a run that reached its end is not relaunched.
				if (withTools) {
					// The run went on after a reply (a queued message): that reply was not its last.
					finalReply = false;
					if (limit !== undefined) return;
					limit = this.stopAtLimit(run, child, options.sandbox);
					if (limit !== undefined) return;
					refreshStopSent = this.stopForRefresh(run, child, options.sandbox) || refreshStopSent;
				} else if (events.stopReason !== "aborted" && events.stopReason !== "error") {
					finalReply = true;
					this.refreshing.delete(id);
				}
			},
			opensPrs,
		);

		// setEncoding keeps a character that a chunk ends inside for the next one.
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			const lines = chunk.split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const line of lines) events.handle(line);
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			run.stderr = (run.stderr + chunk).slice(-8000);
		});

		let over = false;
		const finish = (code: number | null, spawnError?: Error) => {
			if (over) return;
			over = true;
			if (buffer.trim()) events.handle(buffer);
			// The sandbox's stop may still be clearing the run's processes under this id, which a follow-up would start again.
			if (limit) void limit.stopping.then(() => ended(code, spawnError));
			else ended(code, spawnError);
		};
		const ended = (code: number | null, spawnError?: Error) => {
			const refresh = this.refreshing.get(id);
			const limited = limit !== undefined && !finalReply && !this.stopped.has(id);
			if (refresh && !limited && !finalReply && !this.stopped.has(id)) {
				// Not the run's end: done stays pending, and the old launch is cleaned up before the relaunch writes its briefs.
				launch.cleanup();
				this.processes.set(id, { sandbox: options.sandbox, options, env });
				void this.relaunch(run, options, env, refresh, resolveDone);
				return;
			}
			this.processes.delete(id);
			run.endedAt = Date.now();
			let status: Exclude<RunStatus, "running"> = "done";
			// The refresh or limit stop landed after the final reply: the exit code is the stop's, not the run's.
			const killedAfterEnd = (refreshStopSent || limit !== undefined) && finalReply;
			if (limited) {
				status = "failed";
				run.limited = true;
				run.error = limit?.reached;
			} else if (spawnError || (code !== 0 && !killedAfterEnd) || events.stopReason === "error" || events.stopReason === "aborted") {
				status = "failed";
				if (!this.stopped.has(id)) run.error ??= spawnError?.message ?? (run.stderr.trim().split("\n").at(-1) || `exit code ${code}`);
			}
			this.settle(run, options, status);
			if (opensPrs && !run.prUrl && run.endReason === "done") run.prUrl = lastPrUrl(run.output);
			launch.cleanup();
			this.changedSafely();
			resolveDone(run);
		};
		child.on("error", (error) => finish(null, error));
		child.on("close", (code) => finish(code));
	}

	/**
	 * At a safe break, so the saved session can go on later: stops a run that has reached a limit, and returns which, with
	 * the sandbox's stop. Undefined for a run under its limits, and for one already being stopped or whose sandbox is gone.
	 */
	private stopAtLimit(run: SubagentRun, child: ChildProcess, sandbox: Sandbox): { reached: string; stopping: Promise<void> } | undefined {
		const limits = this.runLimits.get(run.id);
		const reached = limits && limitReached(run, limits);
		if (reached === undefined || this.stopped.has(run.id) || !child.pid || sandbox.lost) return undefined;
		const stopping = Promise.resolve()
			.then(() => sandbox.stopRun(run.id, child.pid, () => child.exitCode !== null || child.signalCode !== null))
			.catch(() => {});
		return { reached, stopping };
	}

	/**
	 * At a safe break of a run marked by refreshAll: stops its process, and its exit launches it again. True if it sent the
	 * stop. A run whose sandbox is lost by now, or that the isolation policy now refuses, is not stopped: it goes on as it is.
	 */
	private stopForRefresh(run: SubagentRun, child: ChildProcess, sandbox: Sandbox): boolean {
		const { id } = run;
		const refresh = this.refreshNotes.get(id);
		if (refresh === undefined || this.stopped.has(id) || !child.pid) return false;
		this.refreshNotes.delete(id);
		if (sandbox.lost || refusal(refresh.canRelaunch, run, sandbox) !== undefined) {
			run.refreshPending = false;
			this.changedSafely();
			return false;
		}
		const stopping = Promise.resolve()
			.then(() => sandbox.stopRun(id, child.pid, () => child.exitCode !== null || child.signalCode !== null))
			.catch(() => {});
		this.refreshing.set(id, { ...refresh, stopping });
		return true;
	}

	/** Launches a run again once its refresh stop is through: the same run and id, its session continued with the note. */
	private async relaunch(
		run: SubagentRun,
		old: SpawnOptions,
		env: NodeJS.ProcessEnv,
		refresh: Refresh & { stopping: Promise<void> },
		resolveDone: (run: SubagentRun) => void,
	): Promise<void> {
		// The sandbox's stop may still be clearing the run's processes under this id.
		await refresh.stopping;
		this.refreshing.delete(run.id);
		if (this.stopped.has(run.id)) return this.end(run, old, resolveDone, "stopped");
		// The policy changed while the stop landed: the run is never started again against it.
		const refused = refusal(refresh.canRelaunch, run, old.sandbox);
		if (refused !== undefined) return this.end(run, old, resolveDone, "failed", restartError(new Error(refused)));
		let options: SpawnOptions;
		try {
			options = { ...old, continueNote: refresh.note, agentPrompt: old.agentSource?.() ?? old.agentPrompt };
		} catch (error) {
			return this.end(run, old, resolveDone, "failed", restartError(error));
		}
		this.launch(run, options, env, resolveDone, true);
	}

	/**
	 * Marks each running run that saves its session to restart at its next safe break, continuing with `note`, so it picks
	 * up new skills and agent files. Skips a run its sandbox could not launch again: lost or paused, or one `canRelaunch`
	 * refuses (it returns why), and unmarks such a run if an earlier call marked it. `canRelaunch` is asked again at the
	 * break and before the relaunch, so a run is never started again against a policy that refuses it by then. Returns
	 * how many are marked.
	 */
	refreshAll(note: string, canRelaunch?: RelaunchCheck): number {
		let marked = 0;
		let changed = false;
		for (const run of this.running()) {
			const live = this.processes.get(run.id);
			if (!live?.options.sessionFile || this.stopped.has(run.id)) continue;
			const inFlight = this.refreshing.get(run.id);
			if (live.sandbox.lost || refusal(canRelaunch, run, live.sandbox) !== undefined) {
				// Marked by an earlier refresh and not at its break yet: unmarked, it goes on as it is. One already stopped is checked again before its relaunch.
				if (!inFlight && this.refreshNotes.delete(run.id) && run.refreshPending) {
					run.refreshPending = false;
					changed = true;
				}
				continue;
			}
			// Already stopped for a refresh: its relaunch has not read its files yet.
			if (inFlight) Object.assign(inFlight, { note, canRelaunch });
			else this.refreshNotes.set(run.id, { note, canRelaunch });
			run.refreshPending = true;
			marked++;
		}
		if (marked > 0 || changed) this.changed();
		return marked;
	}

	stop(id: string, reason: "stopped" | "quit" = "stopped"): boolean {
		const live = this.processes.get(id);
		if (!live) return false;
		const { child, sandbox } = live;
		// An explicit stop stays one when Pi quits before the run has exited.
		const why = this.stopped.get(id) ?? reason;
		// Still launching, or between a refresh stop and its relaunch: the launch sees the stop and spawns nothing.
		if (!child) {
			this.stopped.set(id, why);
			return true;
		}
		if (!child.pid) return false;
		this.stopped.set(id, why);
		void sandbox.stopRun(id, child.pid, () => child.exitCode !== null || child.signalCode !== null);
		return true;
	}

	/** Stops every live run. `quit`: Pi is quitting, so each run ends with endReason "quit", not "stopped". */
	stopAll(reason: "stopped" | "quit" = "stopped"): void {
		for (const id of [...this.processes.keys()]) this.stop(id, reason);
	}
}

/** What `check` says of the run: a check that throws refuses it, with its error. */
function refusal(check: RelaunchCheck | undefined, run: SubagentRun, sandbox: Sandbox): string | undefined {
	try {
		return check?.(run, sandbox);
	} catch (error) {
		return (error as Error)?.message ?? String(error);
	}
}

/** Why a refreshed run could not start again. */
function restartError(error: unknown): Error {
	return new Error(`Could not restart the run to pick up updated skills and agent files: ${(error as Error)?.message ?? String(error)}`);
}
