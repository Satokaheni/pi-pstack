// Wires the epic state machine to Pi: role spawns, result routing, the epic tool, the commands and orchestrator mode. effects.ts applies the effects.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { briefPaths, epicStatus, extensionFacts, resolveTestCommand, rolePrompt } from "./briefs.ts";
import type { PiLink } from "./core.ts";
import { Effects, type OrchestratorDeps } from "./effects.ts";
import {
	approve,
	checkSpawn,
	commitsWork,
	dismissAllCutOff,
	phaseAfter,
	recordExit,
	recordPaused,
	recordReview,
	recordSpawn,
	recordUncommitted,
	replan,
	resolveCutOff,
	setRisky,
	startEpic,
	stepForPhase,
	storyCommand,
	storyOf,
	waitingOnMerge,
	type Effect,
	type EpicSize,
	type EpicState,
	type Step,
	type StoryState,
} from "./epic.ts";
import {
	agentImageTag,
	CHECKING,
	type Chosen,
	epicSandboxProblem,
	isolationReport,
	NO_ENGINE,
	notIsolated,
	PausedSandbox,
	sessionSandboxProblem,
	shutdownSandbox,
} from "./isolation.ts";
import { recentLessons } from "./lessons.ts";
import { resolveRoleModel, shortModel, type ModelContext } from "./models.ts";
import { ORCHESTRATOR_TOOLS, restrictedTools, type SessionTools, toolBlocked } from "./orchestrator-mode.ts";
import { claimEpic, HEARTBEAT_MS, type Owner, ownerAlive, pidAlive } from "./owners.ts";
import type { ExtraPrs } from "./pr-state.ts";
import { ReviewResultSchema, schemaForResult, type Finding } from "./results.ts";
import { nextSteps, planPending, spawnProblem, stepsOfRole, waitingOnUser, type Board, type RoleRun } from "./next.ts";
import { normalizeReview } from "./review.ts";
import { choicesFor, cutOffIds, folderProblem, placeProblem, restartNote } from "./resume.ts";
import { configDirs, loadRoles, type Role } from "./roles.ts";
import { isSandboxPaused, PlainSandbox, type Sandbox, SandboxPaused } from "./sandbox.ts";
import { agentProblems, agentsOf, appliesTo, findStep, replanTargets, resultKindOf, workflowProblems, type Step as WorkflowStep } from "./steps.ts";
import type { SubagentManager, SubagentRun } from "./runner.ts";
import { type RunRecord, savesRuns } from "./runs.ts";
import { checkoutRoot, ensureExcluded, epicDir, lessonsFile, loadActiveEpic, mainCheckoutRoot, recoverAfterRestart, saveEpic } from "./store.ts";
import { DEFAULT_WORKFLOW, DUCK_STAGE, EPIC_PAUSED, loadWorkflow, type WorkflowConfig } from "./workflow.ts";

export interface RoleTaskParams {
	role: string;
	story?: string;
	description: string;
	prompt: string;
	model?: string;
	readonly?: boolean;
	subagent_type?: string;
	worktree?: boolean;
	base_branch?: string;
	cwd?: string;
	run_in_background?: boolean;
}

export interface EpicToolParams {
	action: "start" | "status" | "flag_risky";
	name?: string;
	size?: EpicSize;
	story?: string;
	risky?: boolean;
}

type Ctx = ExtensionContext & ModelContext;

/** Which Pi window this orchestrator is, so only one window on a checkout drives its epic. */
export interface Ownership {
	owner: Owner;
	/** Whether another window's owner is alive. By default its heartbeat file and its pid (owners.ts ownerAlive). */
	alive?: (other: Owner) => boolean;
	/** Whether a pid is alive (owners.ts pidAlive by default): just after waking, a live pid counts as a live owner. */
	pidAlive?: (pid: number) => boolean;
	now?: () => number;
}

/** A gap this long between two of this window's owner ticks means the machine slept. */
const WAKE_GAP_MS = 60_000;
/** How long after waking a stale owner whose pid is alive still counts as alive: it woke too, and gets time to beat. */
const WAKE_GRACE_MS = 45_000;

/** What the run record tells the orchestrator about cut-off roles, and how it offers them (set by the core). */
export interface ResumeHooks {
	/** The epic's role runs the record says were cut off: they keep waiting for the user's choice. "unknown": the record cannot be read now. */
	cutOffRoles(slug: string): ReadonlySet<string> | "unknown";
	/** These cut-off roles were dismissed without asking (no UI, or auto mode): their records say so. */
	dismissed(ids: string[]): void;
	/** Offers the epic's cut-off roles, as at startup. */
	offerRoles(ui: ExtensionContext["ui"] | undefined): void;
}

/** Every run id an epic lists as running, its stories' included. */
const runningIds = (state: EpicState): string[] => [...state.running, ...Object.values(state.stories).flatMap((s) => s.running)];

/** The refusal a window gives for every epic write while another window drives the epic. */
export const drivenElsewhere = (epic: { name: string }): string => `epic ${epic.name} is driven by another Pi window`;

const RERUN_TIMEOUT = 120_000;
// How long quit waits for a choice under way, so the container it starts is not left running.
const CLOSE_WAIT_MS = 30_000;
const BLOCK_REASON =
	"Orchestrator mode: the main session keeps only read-only tools and never changes files. Delegate the work through the task tool with a role (see the orchestrate skill), or ask the user to type /orchestrator off.";
/** How long a drop waits for its stopped runs to exit before it removes their worktree. */
const DROP_WAIT = 10_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** True when `work` settles within `ms`. */
function within(work: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		timer.unref?.();
		work.then(
			() => resolve(true),
			() => resolve(true),
		).finally(() => clearTimeout(timer));
	});
}

export class Orchestrator {
	epic: EpicState | undefined;
	/** Orchestrator mode: on by default in the main session. */
	mode = true;
	/** Called after the epic, auto mode or orchestrator mode changes, so the dashboard redraws. Set by the live session. */
	onChange: (() => void) | undefined;
	/** Called with what the epic waits on the user for (waiting()) each time the epic, auto mode or ownership changes. Set by the live session. */
	onWaiting: ((label: string | undefined) => void) | undefined;
	private mainRoot: string | undefined;
	/** The session's own checkout: a linked worktree's folder, or the main checkout. */
	private sessionRoot: string | undefined;
	private config: WorkflowConfig = structuredClone(DEFAULT_WORKFLOW);
	private autoOverride: boolean | undefined;
	private removedTools: string[] = [];
	/** Tools that orchestrator mode turned on and that were off before. */
	private addedTools: string[] = [];
	private readonly mergedPrs = new Set<string>();
	private readonly roleRuns = new Map<string, RoleRun>();
	private ui: ExtensionContext["ui"] | undefined;
	private spawnQueue: Promise<unknown> = Promise.resolve();
	private readonly effects: Effects;
	/** The session's sandbox: chooseSandbox's answer, or the host while it runs. */
	private chosen: Chosen;
	/** The chooseSandbox under way. */
	private choosing: Promise<Chosen> | undefined;
	/** Containers a later choice replaced, or whose engine stopped answering: a run may still use one, so they go at quit. */
	private retired: Sandbox[] = [];
	/** Set at quit: a choice that finishes later is shut down at once. */
	private closed = false;
	/** The choices made so far: each gets a container of its own, so a probe never runs where an agent ran. */
	private generation = 0;
	/** The last ownership answer, reused for HEARTBEAT_MS so settings() (every tool call) does not take the lock each time. */
	private ownerCheck: { slug: string; owns: boolean; expires: number } | undefined;
	/** When this window last ran its owner tick, and when it last woke from a sleep (a long gap between ticks). */
	private lastTick: number | undefined;
	private wokeAt: number | undefined;
	/** The epic whose state this window has loaded and recovered as its owner. Claiming any other one is a takeover. */
	private drives: string | undefined;
	/** When a window that does not own the epic last read state.json. */
	private lastRead: number | undefined;
	/** The run record's side of a restart or takeover: set by the core that has one. */
	resumeHooks: ResumeHooks | undefined;

	constructor(
		private readonly link: PiLink,
		private readonly manager: SubagentManager,
		private readonly deps: OrchestratorDeps,
		private readonly pkgDir: string,
		private readonly report: (run: SubagentRun) => string,
		/** The host sandbox: plain epics, and the session until a container is chosen. */
		private readonly plain: Sandbox = new PlainSandbox(deps),
		/** chooseSandbox for a repository; without it the session stays on the host. */
		private readonly chooser?: (mainRoot: string, config: WorkflowConfig, generation: number, sessionRoot?: string) => Promise<Chosen>,
		/** This Pi window as an epic owner. Without it the orchestrator owns every epic it loads. */
		private readonly ownership?: Ownership,
	) {
		this.chosen = { sandbox: plain, status: plain.status() };
		this.effects = new Effects(
			{
				epic: () => this.epic,
				config: () => this.config,
				mainRoot: () => this.mainRoot as string,
				auto: () => this.auto(),
				ui: () => this.ui,
				roles: () => this.settings().roles,
				sandbox: () => this.sandbox(),
				sandboxProblem: () => this.sandboxProblem(),
				commit: (state) => this.save(state),
				elsewhere: () => this.elsewhere(),
			},
			deps,
			pkgDir,
		);
	}

	auto(): boolean {
		return this.autoOverride ?? this.config.autoMode;
	}

	/**
	 * Where the epic's agents, commands and worktrees run: the host for a plain epic, the session's container for a
	 * container epic. An epic that cannot run now (no container, another engine's volume, a plain epic under
	 * requireIsolation) gets a sandbox that refuses everything, so no caller can reach the wrong place.
	 */
	sandbox(): Sandbox {
		const problem = this.sandboxProblem();
		if (problem) return new PausedSandbox(problem);
		if ((this.epic?.isolation ?? "plain") === "plain") return this.plain;
		return this.chosen.sandbox.mode === "container" ? this.chosen.sandbox : new PausedSandbox(this.chosen.status);
	}

	/** The session's sandbox, for runs outside the epic. */
	sessionSandbox(): Sandbox {
		this.noticeLost();
		return this.chosen.sandbox;
	}

	/**
	 * The sandbox for the main session's own runs (the rubber duck, the task tool), once the choice under way is made. A
	 * string when requireIsolation refuses them.
	 */
	async ownSandbox(): Promise<Sandbox | string> {
		if (this.choosing) await this.choosing;
		try {
			if (this.mainRoot) this.settings();
		} catch {
			// The settings last loaded decide.
		}
		this.noticeLost();
		return sessionSandboxProblem(this.chosen, this.config.requireIsolation) ?? this.chosen.sandbox;
	}

	/**
	 * Where the main session's own tools (bash, read, grep, find, ls) run now: a container sandbox, undefined for the host,
	 * or why they cannot run. Asked per call, since a pause or /isolation changes it. A container epic's paused sandbox
	 * refuses them; a plain epic keeps them on the host unless requireIsolation refuses it; with no epic, the session's.
	 */
	async toolSandbox(): Promise<Sandbox | string | undefined> {
		if (!this.mode) return undefined;
		const own = await this.ownSandbox();
		const epic = this.epic && this.epic.phase !== "done" ? this.epic : undefined;
		if (epic?.isolation === "container") return this.sandboxProblem() ?? this.sandbox();
		// A plain epic's work is on the host, so its tools stay there; under requireIsolation it is refused.
		if (epic) return this.config.requireIsolation ? this.sandboxProblem() : undefined;
		return typeof own === "string" || own.mode === "container" ? own : undefined;
	}

	/** The session's isolation status line. */
	isolationStatus(): string {
		this.noticeLost();
		return this.chosen.status;
	}

	/** Why the active epic's agents and commands cannot run now, if they cannot. */
	private sandboxProblem(): string | undefined {
		this.noticeLost();
		if (!this.epic) return undefined;
		return epicSandboxProblem(this.epic.isolation ?? "plain", this.chosen, this.config.requireIsolation, this.epic.engine);
	}

	/**
	 * Why a run of this window may not start again now, for a refresh, if it may not: what a new run of its kind would be
	 * refused for. A role run asks the epic's policy, an own run or a duck the session's; under requireIsolation a run
	 * on the host is refused whatever its kind. It starts again only in its own sandbox, so never on the host from a container.
	 */
	relaunchProblem(run: SubagentRun, sandbox: Sandbox): string | undefined {
		this.noticeLost();
		const role = run.role !== undefined && run.stage !== DUCK_STAGE;
		const problem = role ? this.sandboxProblem() : sessionSandboxProblem(this.chosen, this.config.requireIsolation);
		if (problem) return problem;
		if (this.config.requireIsolation && sandbox.mode !== "container") return "requireIsolation is on in workflow.json and this run is on the host.";
		return undefined;
	}

	/**
	 * True when the session's container runs another agent image than pstack, Pi and Pi's packages would build now: their
	 * changes reach agents there only after a restart. False with no container. Hashes the files; builds nothing.
	 */
	imageOutdated(): boolean {
		const running = (this.chosen.sandbox as { image?: unknown }).image;
		if (typeof running !== "string") return false;
		return agentImageTag(this.deps.home, this.pkgDir, this.config.isolation.image) !== running;
	}

	/** The chosen container's engine stopped answering: the session falls back to the host, and container epics pause. */
	private noticeLost(): void {
		const current = this.chosen.sandbox;
		if (current === this.plain || !current.lost) return;
		this.retired.push(current);
		this.chosen = { sandbox: this.plain, status: NO_ENGINE };
		this.changed();
	}

	/**
	 * Runs chooseSandbox in the background, in a container of its own. Until it answers the session keeps the sandbox it
	 * has (the host at session start), with the status "checking isolation...". The one it replaces is retired, not shut
	 * down: a run may still use it.
	 */
	private choose(root: string): Promise<Chosen> {
		const chooser = this.chooser;
		if (!chooser) return Promise.resolve(this.chosen);
		const config = this.config;
		const generation = ++this.generation;
		const settled: Promise<Chosen> = Promise.resolve()
			.then(() => chooser(root, config, generation, this.sessionRoot))
			.catch((error): Chosen => ({ sandbox: this.plain, status: notIsolated(error) }))
			.then(async (chosen) => {
				if (this.choosing === settled) this.choosing = undefined;
				if (this.closed) {
					await shutdownSandbox(chosen.sandbox);
					return chosen;
				}
				const old = this.chosen.sandbox;
				if (old !== this.plain && old !== chosen.sandbox) this.retired.push(old);
				this.chosen = chosen;
				this.changed();
				return chosen;
			});
		this.choosing = settled;
		this.chosen = { ...this.chosen, status: CHECKING };
		this.changed();
		return settled;
	}

	/** Quit: shuts down the session's containers. A choice under way gets 30 s to finish, and its container goes too. */
	async closeSandboxes(): Promise<void> {
		this.closed = true;
		if (this.choosing) {
			let timer: NodeJS.Timeout | undefined;
			const limit = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, CLOSE_WAIT_MS);
				timer.unref?.();
			});
			await Promise.race([this.choosing, limit]);
			clearTimeout(timer);
		}
		const all = [this.chosen.sandbox, ...this.retired];
		this.retired = [];
		await Promise.all(all.map(shutdownSandbox));
	}

	/** /isolation: checks the engine again, and shows the status, the engine and what named it. */
	async isolationCommand(ctx: ExtensionContext): Promise<void> {
		const root = this.root(ctx.cwd);
		if (!root) {
			ctx.ui.notify("Isolation needs a git repository: the container mounts its main checkout.", "warning");
			return;
		}
		try {
			this.settings();
		} catch (error) {
			ctx.ui.notify(`pstack configuration error: ${errorText(error)}. Checking isolation with the settings last loaded.`, "warning");
		}
		// One check at a time: a second /isolation reports the check under way.
		if (this.choosing) {
			const chosen = await this.choosing;
			ctx.ui.notify(isolationReport(this.deps.home, chosen), chosen.sandbox.mode === "container" ? "info" : "warning");
			return;
		}
		const before = this.sandboxProblem();
		ctx.ui.notify("pstack: checking isolation. A new agent image can take minutes to build.", "info");
		const chosen = await this.choose(root);
		ctx.ui.notify(isolationReport(this.deps.home, chosen), chosen.sandbox.mode === "container" ? "info" : "warning");
		if (before && !this.sandboxProblem() && this.epic) {
			if (!this.ownsEpic()) ctx.ui.notify(drivenElsewhere(this.epic), "info");
			else this.resumeAfterRestart(`Resumed epic "${this.epic.name}": ${chosen.status}, so the test runs, checks and PRs that waited run now.`);
		}
	}

	private dirs(): string[] {
		return configDirs(this.mainRoot, this.deps.home, this.pkgDir);
	}

	/**
	 * Reads workflow.json and the role files again, so edits apply without a restart. Throws on a bad file.
	 * While an epic is active its stored steps run, so a step rule the file breaks does not stop it; a file that does not
	 * parse or fit the schema pauses it. A writer subagent can edit these files too, so a change to the approval gate,
	 * the orchestrator's tools or a role's model is shown to the user.
	 */
	private settings(): { config: WorkflowConfig; roles: Map<string, Role> } {
		const dirs = this.dirs();
		const active = this.epic !== undefined && this.epic.phase !== "done";
		try {
			this.config = loadWorkflow(dirs, { stepRules: !active });
		} catch (error) {
			if (active) throw new Error(`${errorText(error).replace(/\.$/, "")}. ${EPIC_PAUSED}`);
			throw error;
		}
		if (this.recoveryDeferred && active) {
			this.recoveryDeferred = false;
			// After the caller (a spawn, a command, adopt) is done with these settings, not inside it.
			const epic = (this.epic as EpicState).name;
			void Promise.resolve()
				.then(() => this.resumeAfterRestart(`Resumed epic "${epic}": workflow.json loads again, so the test runs, checks and PRs due at the restart run now.`))
				.catch((error) => this.ui?.notify(`pstack could not resume the epic after the restart: ${errorText(error)}`, "warning"));
		}
		const roles = loadRoles(dirs);
		this.noticeSettingChanges(roles);
		this.ownsEpic();
		return { config: this.config, roles };
	}

	private lastLimits = DEFAULT_WORKFLOW.subagentLimits;

	/** The limits on a subagent started now. A workflow.json that does not load keeps those last read. */
	subagentLimits(): WorkflowConfig["subagentLimits"] {
		try {
			this.lastLimits = loadWorkflow(this.dirs(), { stepRules: false }).subagentLimits;
		} catch {
			// What is wrong with the file is said where its steps are read.
		}
		return this.lastLimits;
	}

	/** The settings last read, to tell the user what changed. */
	private lastSettings: Map<string, string> | undefined;

	private noticeSettingChanges(roles: Map<string, Role>): void {
		const now = new Map<string, string>([
			["autoMode", String(this.config.autoMode)],
			["orchestratorAllowTools", `[${this.config.orchestratorAllowTools.join(", ")}]`],
			["subagentLimits", `${this.config.subagentLimits.turns} turns, $${this.config.subagentLimits.cost}`],
		]);
		for (const [name, role] of roles) now.set(`role ${name}`, `${role.model}${role.thinking ? `:${role.thinking}` : ""}${role.readonly ? " readonly" : ""}`);
		const before = this.lastSettings;
		this.lastSettings = now;
		if (!before) return;
		const changed = [...new Set([...before.keys(), ...now.keys()])]
			.filter((key) => before.get(key) !== now.get(key))
			.map((key) => `${key} ${before.get(key) ?? "unset"} → ${now.get(key) ?? "unset"}`);
		if (changed.length === 0) return;
		const text = `pstack: workflow.json changed or a role file changed since pstack last read them: ${changed.join("; ")}. A subagent may have written it; check .pi/pstack/ if you did not.`;
		this.ui?.notify(text, "warning");
	}

	private root(cwd: string): string | undefined {
		this.mainRoot = mainCheckoutRoot(cwd) ?? this.mainRoot;
		this.sessionRoot = checkoutRoot(cwd) ?? this.sessionRoot;
		return this.mainRoot;
	}

	private changed(): void {
		try {
			this.onChange?.();
		} catch {
			// A dashboard redraw must not break the orchestrator.
		}
		try {
			this.onWaiting?.(this.waiting());
		} catch {
			// Neither must telling herdr.
		}
	}

	/** What the epic waits on the user for (waitingOnUser), or undefined. A window that does not drive the epic waits on nothing. */
	waiting(): string | undefined {
		const epic = this.epic;
		return epic && !this.readOnly() ? waitingOnUser(epic, this.auto()) : undefined;
	}

	// ---- ownership ----

	/**
	 * Whether this window drives the active epic. Claims it (epics/<slug>/owner.json) when no live window owns it; the
	 * answer is reused for HEARTBEAT_MS. Claiming an epic this window was not driving takes it over. True with no active epic.
	 */
	ownsEpic(): boolean {
		const epic = this.epic;
		if (!epic || epic.phase === "done") return true;
		return this.owns(epic.slug);
	}

	/** True while the active epic is driven by another window, as last checked. Asks no one. */
	readOnly(): boolean {
		const epic = this.epic;
		return epic !== undefined && epic.phase !== "done" && this.ownerCheck?.owns === false;
	}

	/** `fresh` asks again even when the last answer is recent: before a save, or a step that reaches outside pstack. */
	private owns(slug: string, fresh = false): boolean {
		const ownership = this.ownership;
		const root = this.mainRoot;
		if (!ownership || !root) return true;
		const now = (ownership.now ?? Date.now)();
		const last = this.ownerCheck;
		if (!fresh && last?.slug === slug && now < last.expires) return last.owns;
		const pid = ownership.pidAlive ?? pidAlive;
		const beating = ownership.alive ?? ((other: Owner) => ownerAlive(root, other, now, pid));
		// Just after a sleep every window's heartbeat is stale: an owner whose pid is alive gets WAKE_GRACE_MS to beat again.
		const grace = this.wokeAt !== undefined && now - this.wokeAt < WAKE_GRACE_MS ? this.wokeAt + WAKE_GRACE_MS : undefined;
		const alive = grace === undefined ? beating : (other: Owner) => beating(other) || pid(other.pid);
		let owns: boolean;
		try {
			owns = claimEpic(root, slug, ownership.owner, now, alive);
		} catch {
			// The lock did not come free: keep the last answer, and ask again at the next check. A window that does not drive
			// the epic then takes it over at its next claim, the cut-off roles included.
			const kept = last?.slug === slug && last.owns;
			if (!kept) this.drives = undefined;
			return kept;
		}
		this.ownerCheck = { slug, owns, expires: Math.min(now + HEARTBEAT_MS, grace ?? Infinity) };
		if (!owns) this.drives = undefined;
		if (!owns && last?.slug === slug && last.owns) {
			const name = this.epic?.slug === slug ? this.epic.name : slug;
			this.ui?.notify(`pstack: ${drivenElsewhere({ name })} now, so this window stopped driving it. What it was doing for the epic is not saved, and nothing more is done here.`, "warning");
		}
		if (owns && this.drives !== slug) {
			this.drives = slug;
			this.takeOver();
		} else if (last?.owns !== owns) this.changed();
		return owns;
	}

	/**
	 * This window now drives an epic another window drove: it reads state.json afresh, clears the runs that window had
	 * (none of them is this window's), and redoes the test runs, checks and PRs that were due.
	 */
	takeOver(): void {
		const root = this.mainRoot;
		if (!root) return;
		const { epic } = loadActiveEpic(root);
		const recovered = epic && this.recoverRoles(epic);
		this.epic = recovered?.state;
		this.drives = epic?.slug;
		this.changed();
		if (!epic || !recovered) return;
		this.ui?.notify(`pstack: this window now drives epic "${epic.name}": the Pi window that drove it stopped.`, "info");
		this.resumeHooks?.dismissed(recovered.dismissed);
		this.resumeAfterRestart(`Took over epic "${epic.name}" from a Pi window that stopped.`);
		this.resumeHooks?.offerRoles(this.ui);
	}

	/**
	 * After a restart or a takeover: the roles the record says were cut off keep waiting for the user's choice, and every
	 * other run the epic lists is dropped. Without a UI to ask, or in auto mode, those roles are dismissed too, so the epic
	 * keeps moving; `dismissed` names them. While the record cannot be read, every run the epic lists waits, and none is
	 * dismissed: /resume-agents offers them once it can be.
	 */
	private recoverRoles(epic: EpicState): { state: EpicState; dismissed: string[] } {
		const cut = this.resumeHooks?.cutOffRoles(epic.slug) ?? new Set<string>();
		if (cut === "unknown") return { state: recoverAfterRestart(epic, new Set(runningIds(epic))), dismissed: [] };
		const recovered = recoverAfterRestart(epic, cut);
		if (this.ui && !this.auto()) return { state: recovered, dismissed: [] };
		return { state: dismissAllCutOff(recovered), dismissed: cutOffIds(recovered) };
	}

	/** A window that does not drive the epic reads state.json again, at most every HEARTBEAT_MS, to show it current. */
	private reread(): void {
		const root = this.mainRoot;
		if (!root || !this.ownership) return;
		const now = (this.ownership.now ?? Date.now)();
		if (this.lastRead !== undefined && now - this.lastRead < HEARTBEAT_MS) return;
		this.lastRead = now;
		const { epic } = loadActiveEpic(root);
		// An epic this window finished stays shown until another starts.
		if (epic || this.epic?.phase !== "done") this.epic = epic;
	}

	/**
	 * The heartbeat tick: a window that does not drive the epic (or has none) reads state.json again, and takes the epic
	 * over once its owner has stopped.
	 */
	checkOwner(): void {
		if (!this.mainRoot) return;
		const now = (this.ownership?.now ?? Date.now)();
		if (this.lastTick !== undefined && now - this.lastTick > WAKE_GAP_MS) this.wokeAt = now;
		this.lastTick = now;
		const shown = this.epic;
		if (this.readOnly() || !shown || shown.phase === "done") this.reread();
		if (!this.ownsEpic() || this.epic !== shown) this.changed();
	}

	/**
	 * Saves the epic, saying whether state.json was written. In auto mode an epic awaiting approval is approved first.
	 * Only the window that drives the epic saves it, asked afresh each time. A claim made just now took the epic over and
	 * loaded state.json afresh, so state built from before is not saved over it. A refused save's note says so; the
	 * caller must not act on the state it did not save, nor report it as done.
	 */
	private save(state: EpicState): { notes: string[]; saved: boolean } {
		const driving = this.drives === state.slug;
		if (!this.owns(state.slug, true)) return { notes: [`not saved: ${drivenElsewhere(state)}`], saved: false };
		if (!driving) return { notes: [`not saved: this window took epic ${state.name} over and read its state.json afresh`], saved: false };
		const notes: string[] = [];
		if (state.phase === "awaiting-approval" && !state.approved && this.auto() && !planPending(state)) {
			state = approve(state, this.config);
			notes.push(`Auto mode approved the plan; the epic is now at ${state.phase}.`);
		}
		// Written first: a save that throws leaves the epic in memory as state.json still has it.
		saveEpic(this.mainRoot as string, state);
		this.epic = state;
		this.changed();
		return { notes, saved: true };
	}

	/** Why this window must not act for the epic now (asked afresh, not from the cache), or undefined when it drives it. */
	private elsewhere(): string | undefined {
		const epic = this.epic;
		if (!epic || epic.phase === "done") return undefined;
		const driving = this.drives === epic.slug;
		return this.owns(epic.slug, true) && driving ? undefined : drivenElsewhere(epic);
	}

	/** Sends through the live session's Pi. Never throws: with no live session the message is dropped and logged. */
	private send(text: string): void {
		this.link.call("a pstack message", (pi) =>
			pi.sendMessage({ customType: "pstack-epic", content: text, display: true }, { triggerTurn: true, deliverAs: "followUp" }),
		);
	}

	/** Sends one message to the orchestrator once `work` is done: its lines, then what can start next. Never rejects. */
	private async followUp(work: Promise<string[] | undefined>, lead?: string): Promise<void> {
		let lines: string[] | undefined;
		try {
			lines = await work;
		} catch (error) {
			lines = [`pstack could not finish recording this: ${errorText(error)}`];
		}
		if (lines === undefined) return;
		let next: string;
		try {
			next = this.next();
		} catch (error) {
			next = `pstack could not work out what is next: ${errorText(error)}`;
		}
		const body = [...lines, next].filter(Boolean).join("\n");
		this.send(lead ? `${lead}\n\n## pstack\n${body}` : body);
	}

	// ---- session ----

	/** Loads settings for a session and applies orchestrator mode to its tools. `loaded` is false when the settings did not load. */
	private bindSession(ctx: ExtensionContext): { root: string | undefined; loaded: boolean } {
		this.ui = ctx.hasUI ? ctx.ui : undefined;
		const root = this.root(ctx.cwd);
		let loaded = true;
		try {
			if (root) this.settings();
		} catch (error) {
			loaded = false;
			this.ui?.notify(`pstack: ${errorText(error)}`, "warning");
		}
		if (this.mode) this.setMode(true);
		return { root, loaded };
	}

	/** A session in a runtime that adopted this core (after /new, /resume, /fork or /reload): the runs, epic and effects carry on. */
	adopt(ctx: ExtensionContext): void {
		this.bindSession(ctx);
		this.ownsEpic();
	}

	/** The session's Pi is gone; its UI must not be used again. */
	detach(): void {
		this.ui = undefined;
	}

	/**
	 * The first session of the process: loads the active epic and redoes the test runs and PRs due when Pi stopped. The
	 * roles the run record says were cut off keep waiting for the user's choice (resumeHooks). Returns the cut-off roles
	 * it dismissed instead, having no UI to ask or being in auto mode.
	 */
	async sessionStart(ctx: ExtensionContext): Promise<string[]> {
		// The active epic is read before the settings: it runs its stored steps, so workflow.json loads for it as for a spawn.
		const found = this.root(ctx.cwd);
		const { epic, skipped } = found ? loadActiveEpic(found) : { epic: undefined, skipped: [] };
		if (found) {
			this.epic = epic;
			// The recovery below is this window's takeover, if it gets the epic.
			this.drives = epic?.slug;
		}
		// An epic from before the run record lists ids no record has: a new run never takes one of them.
		if (epic) this.manager.seedIds(runningIds(epic));
		const { root, loaded } = this.bindSession(ctx);
		if (!root) return [];
		// Once per core: a later session of the process (/new, /resume) keeps the session's sandbox.
		if (this.generation === 0) void this.choose(root);
		if (skipped.length > 0) {
			this.ui?.notify(`pstack could not read these epics and skipped them: ${skipped.join(", ")}. Fix or remove their state.json in ${join(root, ".pi", "pstack", "epics")}.`, "warning");
		}
		if (!epic) {
			this.changed();
			return [];
		}
		// A lock timeout in bindSession cleared this; the recovery below is still the takeover.
		this.drives = epic.slug;
		if (!this.ownsEpic()) {
			// Another window drives it, or the lock did not come free: this one shows it and leaves its runs and state.json
			// alone, and a later claim takes it over.
			this.drives = undefined;
			this.ui?.notify(drivenElsewhere(epic), "info");
			this.changed();
			return [];
		}
		const { state, dismissed } = this.recoverRoles(epic);
		this.epic = state;
		if (!loaded) {
			// Paused until workflow.json loads (bindSession said so): the runs Pi lost are cleared, and the recovery waits for the next settings load.
			saveEpic(root, this.epic);
			this.changed();
			this.recoveryDeferred = true;
			return dismissed;
		}
		this.resumeAfterRestart(`Resumed epic "${epic.name}" after a restart.`);
		return dismissed;
	}

	/** Set when a restart found workflow.json unloadable: the restart's recovery runs once the settings load. */
	private recoveryDeferred = false;

	/** Redoes the test runs, checks and PRs that were due when Pi stopped, from the current epic; no role is respawned. */
	private resumeAfterRestart(lead: string): void {
		if (this.closed || !this.epic || this.epic.phase === "done" || !this.ownsEpic()) return;
		// A container epic, or any epic under requireIsolation, waits for the session's sandbox to be chosen.
		if (this.choosing && this.sandboxProblem()) {
			void this.choosing.then(() => this.resumeAfterRestart(lead));
			return;
		}
		const paused = this.sandboxProblem();
		if (paused) {
			// Saved with its lost runs cleared; what was due stays due until the epic can run.
			const { notes, saved } = this.save(this.epic);
			this.ui?.notify(saved ? [`pstack: epic "${this.epic.name}" is paused: ${paused}`, ...notes].join("\n") : notes.join("\n"), "warning");
			return;
		}
		const { notes, saved } = this.save(this.epic);
		if (!saved) {
			// Not saved: nothing that was due is redone here.
			this.ui?.notify(notes.join("\n"), "warning");
			return;
		}
		const epic = this.epic;
		const effects: Effect[] = [];
		for (const id of epic.order) {
			const s = epic.stories[id];
			if (s.testsPending) effects.push({ type: "run-tests", story: id });
			else if (s.checkPending) effects.push({ type: "run-check", story: id, step: s.stage });
			else if (findStep(epic.steps, s.stage)?.kind === "pr") effects.push({ type: "open-pr", story: id, draft: false });
		}
		if (effects.length > 0 || notes.length > 0) {
			void this.followUp(this.effects.apply(effects).then((lines) => [...notes, ...lines]), lead);
		}
	}

	// ---- orchestrator mode ----

	/** The tools orchestrator mode keeps: its read-only set and workflow.json orchestratorAllowTools. */
	allowedTools(): Set<string> {
		return new Set([...ORCHESTRATOR_TOOLS, ...this.config.orchestratorAllowTools]);
	}

	setMode(on: boolean): void {
		this.mode = on;
		this.changed();
		const pi = this.link.live;
		if (!pi) return;
		this.link.call("a tool change", () => {
			if (on) return this.restrictTools(pi);
			const added = new Set(this.addedTools);
			pi.setActiveTools([...new Set([...pi.getActiveTools().filter((t) => !added.has(t)), ...this.removedTools])]);
			this.removedTools = [];
			this.addedTools = [];
		});
	}

	/** Leaves only orchestrator mode's tools on, and remembers what it changed for /orchestrator off. */
	restrictTools(pi: SessionTools): void {
		const before = pi.getActiveTools();
		const allowed = this.allowedTools();
		pi.setActiveTools(restrictedTools(before, allowed, this.config.orchestratorAllowTools));
		this.removedTools = [...new Set([...this.removedTools, ...before.filter((t) => !allowed.has(t))])];
		this.addedTools = [...new Set([...this.addedTools, ...pi.getActiveTools().filter((t) => !before.includes(t))])];
	}

	toolCall(event: ToolCallEvent): ToolCallEventResult | undefined {
		if (!this.mode) return undefined;
		const command = event.toolName === "bash" ? String(event.input.command ?? "") : undefined;
		return toolBlocked(event.toolName, command, this.allowedTools()) ? { block: true, reason: BLOCK_REASON } : undefined;
	}

	promptLines(): string[] {
		if (!this.mode) return [];
		const lines = [
			"",
			`You are the orchestrator. Never edit code. Read ${join(this.pkgDir, "skills", "orchestrate", "SKILL.md")} for any request that changes code.`,
		];
		const state = this.epic;
		if (state && state.phase !== "done") {
			const stories = state.order.map((id) => `${id} ${state.stories[id].stage}`).join(", ");
			lines.push(
				`Active epic: "${state.name}" (slug ${state.slug}), ${state.size}, phase ${state.phase}${this.auto() ? ", auto mode on" : ""}${stories ? `; stories: ${stories}` : ""}. Run epic status for details.`,
			);
		}
		return lines;
	}

	// ---- role tasks ----

	async roleTask(params: RoleTaskParams, signal: AbortSignal | undefined, ctx: Ctx): Promise<string> {
		const turn = this.spawnQueue.then(() => this.spawnRole(params, ctx));
		this.spawnQueue = turn.catch(() => undefined);
		const spawned = await turn;
		if (typeof spawned === "string") return spawned;
		const { run, started } = spawned;
		if (run.background) {
			void run.done.then((finished) => this.followUp(this.onExit(finished), this.report(finished)));
			return started;
		}
		const onAbort = () => this.manager.stop(run.id);
		signal?.addEventListener("abort", onAbort, { once: true });
		const finished = await run.done;
		signal?.removeEventListener("abort", onAbort);
		const lines = (await this.onExit(finished)) ?? [];
		return [this.report(finished), "", "## pstack", ...lines, this.next()].join("\n");
	}

	/**
	 * The step a spawn of `role` runs, from the epic's own steps: the step the story (or the epic, for project steps) is at
	 * when the role is one of its agents, else the first step that names the role, which checkSpawn then refuses as out of order.
	 * Undefined when no step names the role.
	 */
	private stepToRun(role: string, story: string | undefined): string | undefined {
		const state = this.epic;
		const candidates = stepsOfRole(state?.steps ?? this.config.steps, role);
		if (!state) return candidates[0];
		const approvalAt = state.steps.project.findIndex((step) => step.kind === "approval");
		const phase = state.phase === "awaiting-approval" ? phaseAfter(state, approvalAt) : state.phase;
		const at = story === undefined ? stepForPhase(state, phase)?.id : state.stories[story]?.stage;
		return at !== undefined && candidates.includes(at) ? at : candidates[0];
	}

	/** Checks a role spawn and starts it. Spawns run one at a time, so two calls cannot both pass the same check. */
	private async spawnRole(params: RoleTaskParams, ctx: Ctx): Promise<string | { run: SubagentRun; started: string }> {
		const given = (["model", "readonly", "subagent_type", "worktree", "base_branch", "cwd"] as const).filter((key) => params[key] !== undefined);
		if (given.length > 0) {
			return `A task with role takes no ${given.join(", ")}: the role file sets the model, thinking and readonly flag, and pstack picks the story's worktree. Call task again without ${given.join(" or ")}.`;
		}
		const root = this.root(ctx.cwd);
		if (!root) return "Role tasks need a git repository: the epic lives in its main checkout.";
		let settings: ReturnType<Orchestrator["settings"]>;
		try {
			settings = this.settings();
		} catch (error) {
			return `pstack configuration error: ${errorText(error)}`;
		}
		if (this.epic && !this.ownsEpic()) return drivenElsewhere(this.epic);
		const { config, roles } = settings;
		// The epic runs its own copy of the steps, so a workflow.json edited mid-epic changes nothing here.
		const steps = this.epic?.steps ?? config.steps;
		const stage = this.stepToRun(params.role, params.story);
		if (!stage) {
			const agents = [...new Set([...steps.project, ...steps.story].flatMap(agentsOf))];
			return `Role ${params.role} has no step in the workflow. Step agents: ${agents.join(", ")}.`;
		}
		const role = roles.get(params.role);
		if (!role) return `No role file defines ${params.role}. Looked in ${this.dirs().map((dir) => join(dir, "agents")).join(", ")}.`;
		let choice: ReturnType<typeof resolveRoleModel>;
		try {
			choice = resolveRoleModel(role, ctx);
		} catch (error) {
			return errorText(error);
		}
		if (!this.epic) return "No active epic. Run the epic tool with action start first.";
		// A container epic waits for the session's container while it is being chosen; then, without one, it is paused.
		if (this.choosing && this.sandboxProblem()) await this.choosing;
		const paused = this.sandboxProblem();
		if (paused) return paused;

		const approved = this.epic.phase === "awaiting-approval" ? this.save(this.epic) : { notes: [], saved: true };
		if (!approved.saved) return approved.notes.join("\n");
		const notes = approved.notes;
		const story = params.story;
		const check = checkSpawn(this.epic, config, stage, story, this.auto());
		if (!check.ok) return [...notes, check.reason].join("\n");
		const extra = spawnProblem(this.board(), stage, story, role.name);
		if (extra) return [...notes, extra].join("\n");

		const id = this.manager.reserveId();
		let worktree: { branch: string; dir: string; base: string; start?: string; note?: string } | undefined;
		let made: { branch: string; dir: string } | undefined;
		const s = story === undefined ? undefined : this.epic.stories[story];
		if (story !== undefined && s?.worktree && s.branch) worktree = { branch: s.branch, dir: s.worktree, base: s.base ?? "" };
		else if (story !== undefined && s) {
			try {
				worktree = await this.effects.makeWorktree(story, s, id);
			} catch (error) {
				if (isSandboxPaused(error)) return this.sandboxProblem() ?? error.message;
				return `Could not create the worktree for story ${story}: ${errorText(error)}`;
			}
			made = worktree;
			if (worktree.note) notes.push(worktree.note);
		}
		// A worktree this spawn made and then gave up on goes with its branch.
		const giveUp = async (why: string) => [why, ...(made ? await this.effects.removeWorktree(made.dir, made.branch) : [])].join("\n");

		// Agents read and write the epic folder in the sandbox: it gets the host's copy first, a proof step's story folder included.
		const sandbox = this.sandbox();
		try {
			if (findStep(this.epic.steps, stage)?.kind === "proof" && story !== undefined) mkdirSync(join(epicDir(root, this.epic.slug), "proof", story), { recursive: true });
			await sandbox.seedEpic(root, this.epic.slug);
		} catch (error) {
			if (isSandboxPaused(error)) return giveUp(this.sandboxProblem() ?? error.message);
			return giveUp(`Could not copy the epic folder into the sandbox: ${errorText(error)}`);
		}
		// A run that ended while git or the sandbox worked may have changed the epic (a dependency dropped, say), or the engine may be gone.
		const again = checkSpawn(this.epic, config, stage, story, this.auto());
		const problem = this.sandboxProblem() ?? (again.ok ? spawnProblem(this.board(), stage, story, role.name) : again.reason);
		if (problem) return giveUp(problem);
		// A container passes in only an API key: without one the run could only fail, a no-result round each time.
		const keyless = sandbox.keyProblem?.(choice.model);
		if (keyless) return giveUp(keyless);
		let sessionFile: string | undefined;
		try {
			sessionFile = savesRuns() ? sandbox.sessionFile(root, id) : undefined;
		} catch (error) {
			if (isSandboxPaused(error)) return giveUp(this.sandboxProblem() ?? error.message);
			return giveUp(`Could not place the run's session: ${errorText(error)}`);
		}

		// The agent changes the story's worktree: asked afresh, in case another window took the epic over meanwhile.
		const away = this.elsewhere();
		if (away) return giveUp(away);
		const state = recordSpawn(this.epic, stage, story, id);
		if (story !== undefined && worktree) {
			Object.assign(state.stories[story], { worktree: worktree.dir, branch: worktree.branch, base: worktree.base });
			if (worktree.start) state.stories[story].startSha = worktree.start;
		}
		const brief = this.roleBrief(role, state, config, roles, root, stage, story, sandbox);
		const background = (params.run_in_background ?? true) && ctx.hasUI;
		const run = this.manager.start(id, {
			label: params.description,
			agent: role.name,
			prompt: `${params.prompt}\n\n${brief.facts}`,
			cwd: worktree?.dir ?? root,
			model: choice.model,
			thinking: choice.thinking,
			modelNote: choice.note,
			readonly: role.readonly,
			background,
			agentPrompt: brief.agentPrompt,
			agentSource: this.roleSource(id, role.name, state, root, stage, story, sandbox),
			worktree: worktree && { branch: worktree.branch, dir: worktree.dir },
			depth: 0,
			env: brief.env,
			role: role.name,
			story,
			stage,
			sandbox,
			sessionFile,
			record: { kind: "role", epic: state.slug, story, stage },
		});
		this.roleRuns.set(id, { role: role.name, stage, story });
		const recorded = this.save(state);
		if (!recorded.saved) {
			// The spawn was not recorded, so the run must not go on.
			this.roleRuns.delete(id);
			this.manager.stop(id);
			return giveUp(recorded.notes.join("\n"));
		}
		notes.push(...recorded.notes);

		const what = `${role.name} (${stage}${story === undefined ? "" : `, story ${story}`})`;
		const where = worktree ? ` in ${worktree.dir} on branch ${worktree.branch}` : "";
		const after = background ? " Its report and what to spawn next arrive as a message when it finishes." : "";
		const started = `Started subagent ${id} "${params.description}" as ${what} on ${shortModel(choice.model, choice.thinking) || "the default model"}${where}.${after}`;
		return { run, started: [...notes, started].join("\n") };
	}

	/**
	 * What a role run of `stage` is given beyond its task: the facts for its brief, its role prompt and its environment
	 * (role, step, result kind, story). A spawn and a continue both build them here.
	 */
	private roleBrief(
		role: Role,
		state: EpicState,
		config: WorkflowConfig,
		roles: Map<string, Role>,
		root: string,
		stage: string,
		story: string | undefined,
		sandbox: Sandbox,
	): { facts: string; agentPrompt: string; env: Record<string, string> } {
		const spawned = story === undefined ? undefined : state.stories[story];
		const testCommand = spawned ? resolveTestCommand(config, spawned, spawned.worktree, root) : undefined;
		const step = findStep(state.steps, stage) as WorkflowStep;
		const toPath = briefPaths(sandbox, root, state.slug, this.pkgDir);
		const facts = extensionFacts({
			state,
			config,
			mainRoot: root,
			step: stage,
			story,
			testCommand,
			lessonsPath: lessonsFile(root),
			roleFiles: [...roles.values()].map((r) => r.source),
			userAgentsDir: this.effects.userAgentsDir(),
			toPath,
		});
		const lessons = role.kind === "author" ? recentLessons(lessonsFile(root), role.name, config.lessonsPerBrief) : "";
		return {
			facts,
			agentPrompt: rolePrompt(role, this.pkgDir, lessons, toPath),
			env: { PSTACK_ROLE: role.name, PSTACK_STAGE: stage, PSTACK_RESULT: resultKindOf(step) ?? "", PSTACK_STORY: story ?? "" },
		};
	}

	/**
	 * A role run's prompt as its role file says now, for a refresh: the role file read again through loadRoles, and the
	 * prompt rebuilt by roleBrief; nothing else changes. A file gone or malformed keeps the run's prompt (undefined), with
	 * a warning in the log.
	 */
	private roleSource(id: string, name: string, state: EpicState, root: string, stage: string, story: string | undefined, sandbox: Sandbox): () => string | undefined {
		return () => {
			try {
				const roles = loadRoles(configDirs(root, this.deps.home, this.pkgDir));
				const role = roles.get(name);
				if (!role) throw new Error(`no role file defines ${name}`);
				return this.roleBrief(role, state, this.config, roles, root, stage, story, sandbox).agentPrompt;
			} catch (error) {
				this.link.log(`pstack: run ${id} keeps its ${name} prompt; its role file could not be read again: ${errorText(error)}`);
				return undefined;
			}
		};
	}

	// ---- cut-off roles ----

	/**
	 * Continues a role run a restart cut off, from its saved session under the same id, on its recorded model, with its
	 * role prompt and environment rebuilt as at spawn. It passes the same checks as a spawn: the epic's sandbox (waiting
	 * for the choice under way), a run recorded in the place the epic's agents run now, an API key in a container. A story's
	 * role works in the story's own worktree; only an epic-level one uses its record's folder, once that is checked. `claim`
	 * takes the record for this window, after every check. Undefined on success, else why not.
	 */
	async continueRole(record: RunRecord, claim: () => boolean): Promise<string | undefined> {
		const why = (reason: string) => `Cannot continue ${record.id}: ${reason.replace(/\.$/, "")}.`;
		const root = this.mainRoot;
		const stage = record.stage;
		const epic = this.epic;
		if (!root || !epic || epic.phase === "done" || record.epic !== epic.slug) return why("its epic is not the active epic");
		if (!this.ownsEpic()) return why(drivenElsewhere(epic));
		if (stage === undefined) return why("its step is not recorded");
		const story = record.story;
		const s = story === undefined ? undefined : storyOf(epic, story);
		if (story !== undefined && !s) return why(`story ${story} is not in the epic`);
		if (!(s ?? epic).cutOff?.includes(record.id)) return why("the epic does not wait on it");
		if (!choicesFor(record, epic).includes("continue")) return why(`its story has moved past ${stage}`);
		let settings: ReturnType<Orchestrator["settings"]>;
		try {
			settings = this.settings();
		} catch (error) {
			return why(`pstack configuration error: ${errorText(error)}`);
		}
		const role = settings.roles.get(record.agent);
		if (!role) return why(`no role file defines ${record.agent}`);
		if (this.choosing && this.sandboxProblem()) await this.choosing;
		const paused = this.sandboxProblem();
		if (paused) return why(paused);
		const sandbox = this.sandbox();
		let worktree = record.worktree && record.branch ? { branch: record.branch, dir: record.worktree } : undefined;
		if (s) {
			if (!s.worktree || !s.branch) return why(`story ${story} has no worktree`);
			worktree = { branch: s.branch, dir: s.worktree };
		} else {
			const bad = await folderProblem(root, [record.cwd, ...(worktree ? [worktree.dir] : [])], this.deps.exec);
			if (bad) return why(bad);
		}
		const cwd = worktree?.dir ?? record.cwd;
		const place = await placeProblem({ ...record, cwd, worktree: worktree?.dir, branch: worktree?.branch }, sandbox, root);
		if (place) return why(place);
		const keyless = sandbox.keyProblem?.(record.model);
		if (keyless) return why(keyless);
		try {
			await sandbox.seedEpic(root, epic.slug);
		} catch (error) {
			return why(isSandboxPaused(error) ? (this.sandboxProblem() ?? error.message) : `could not copy the epic folder into the sandbox: ${errorText(error)}`);
		}
		const away = this.elsewhere();
		if (away) return why(away);
		// A run that ended while the sandbox worked may have changed the epic.
		const state = this.epic as EpicState;
		if (!(story === undefined ? state : storyOf(state, story))?.cutOff?.includes(record.id)) return why("the epic does not wait on it");
		let brief: ReturnType<Orchestrator["roleBrief"]>;
		try {
			brief = this.roleBrief(role, state, settings.config, settings.roles, root, stage, story, sandbox);
		} catch (error) {
			return why(errorText(error));
		}
		if (!claim()) return why("another Pi window took it");
		let run: SubagentRun;
		try {
			run = this.manager.start(record.id, {
				label: record.label,
				agent: role.name,
				prompt: "",
				cwd,
				model: record.model,
				thinking: record.thinking,
				readonly: record.readonly,
				background: true,
				agentPrompt: brief.agentPrompt,
				agentSource: this.roleSource(record.id, role.name, state, root, stage, story, sandbox),
				worktree,
				depth: 0,
				env: brief.env,
				role: role.name,
				story,
				stage,
				sandbox,
				sessionFile: record.sessionFile,
				continueNote: restartNote(record.endedAt ?? record.lastActivity, cwd),
				record: { kind: "role", epic: state.slug, story, stage },
			});
		} catch (error) {
			return why(errorText(error));
		}
		this.roleRuns.set(record.id, { role: role.name, stage, story });
		let recorded: { notes: string[]; saved: boolean };
		try {
			recorded = this.save(resolveCutOff(state, record.id, "continue"));
		} catch (error) {
			recorded = { notes: [`could not save the epic: ${errorText(error)}`], saved: false };
		}
		if (!recorded.saved) {
			// The epic still waits on it: stopped as a quit, its record stays cut off, to be offered again once it has exited.
			this.roleRuns.delete(record.id);
			this.manager.stop(record.id, "quit");
			await run.done;
			return why(recorded.notes.join(" "));
		}
		void run.done.then((finished) => this.followUp(this.onExit(finished), this.report(finished)));
		return undefined;
	}

	/** Dismisses cut-off role runs: their steps can spawn again, and the orchestrator hears so with what is next. */
	dismissRoles(ids: string[]): { notes: string[]; saved: boolean } {
		const epic = this.epic;
		if (!epic || ids.length === 0) return { notes: [], saved: true };
		const result = this.save(ids.reduce((state, id) => resolveCutOff(state, id, "dismiss"), epic));
		if (result.saved) {
			const which = ids.length === 1 ? `run ${ids[0]}; its step` : `runs ${ids.join(", ")}; their steps`;
			void this.followUp(Promise.resolve([...result.notes, `Dismissed the cut-off ${which} can start again.`]));
		}
		return result;
	}

	// ---- results and effects ----

	/**
	 * Records a role run's result and applies the effects. Undefined when nothing needs reporting: a dropped story's run, or
	 * one Pi's quit cut off, which has no result. The epic keeps listing that one, and the next start offers it.
	 */
	private async onExit(run: SubagentRun): Promise<string[] | undefined> {
		if (run.endReason === "quit") {
			this.roleRuns.delete(run.id);
			return undefined;
		}
		const meta = this.roleRuns.get(run.id);
		if (!meta || !this.epic) {
			this.roleRuns.delete(run.id);
			return [];
		}
		if (this.drives !== this.epic.slug || !this.ownsEpic()) {
			// Another window took the epic over while this run went on (this window's heartbeat went stale): that window counts it as lost.
			this.roleRuns.delete(run.id);
			return [drivenElsewhere(this.epic)];
		}
		try {
			return await this.recordRun(run, meta);
		} finally {
			// Also when recording threw.
			this.roleRuns.delete(run.id);
		}
	}

	private async recordRun(run: SubagentRun, meta: RoleRun): Promise<string[] | undefined> {
		if (!this.epic) return [];
		const { stage, story, role } = meta;
		const lines: string[] = [];
		let blockers: Finding[] = [];
		let step: Step;
		try {
			step = await this.recordChecked(run, meta, lines, (found) => (blockers = found));
		} catch (error) {
			if (!isSandboxPaused(error)) throw error;
			// The sandbox went away: what the run did cannot be copied, rerun or checked, so it counts for nothing.
			blockers = [];
			step = recordPaused(this.epic, stage, story, run.id, this.sandboxProblem() ?? error.message);
		}
		// Recorded: the run no longer counts as live (until now a second interrogator of this role was refused).
		this.roleRuns.delete(run.id);
		const at = story === undefined ? undefined : step.state.stories[story]?.stage;
		if (at === "dropped" || at === "blocked") {
			const { notes, saved } = this.save(step.state);
			return saved ? undefined : notes;
		}
		const { notes, saved } = this.save(step.state);
		lines.push(...notes);
		// Not saved (another window drives the epic now): what the step would do next is not done either.
		if (saved) lines.push(...(await this.effects.apply(step.effects)));
		if (blockers.length > 0) {
			lines.push("Proven blockers, to paste into the author's brief:");
			for (const b of blockers) {
				const proof = b.command ? `\`${b.command}\`${b.excerpt ? ` printed: ${b.excerpt}` : ""}` : `${b.location ?? "?"}: ${b.change ?? "?"}`;
				lines.push(`- ${b.title} (${proof})`);
			}
		}
		return lines;
	}

	/**
	 * Copies the run's epic files out, checks its result in the sandbox and records it. Throws SandboxPaused, before
	 * anything is recorded, when the sandbox cannot be used.
	 */
	private async recordChecked(run: SubagentRun, meta: RoleRun, lines: string[], setBlockers: (found: Finding[]) => void): Promise<Step> {
		const epic = () => this.epic as EpicState;
		const pauseCheck = () => {
			const paused = this.sandboxProblem();
			if (paused) throw new SandboxPaused(paused);
		};
		pauseCheck();
		// What the run wrote in the epic folder reaches the host first, whatever the run's result.
		try {
			lines.push(...(await this.sandbox().syncEpic(this.mainRoot as string, epic().slug)));
		} catch (error) {
			if (isSandboxPaused(error)) throw error;
			lines.push(`Could not copy the epic folder out of the sandbox: ${errorText(error)}`);
		}
		const { stage, story, role } = meta;
		const result = run.status === "stopped" ? undefined : run.result;
		let step: Step;
		const workflowStep = findStep(epic().steps, stage);
		const kind = workflowStep && resultKindOf(workflowStep);
		if (workflowStep && kind === "review") {
			if (result !== undefined && Value.Check(ReviewResultSchema, result)) {
				const rerunTests = workflowStep.rerunTests === true;
				const review = await normalizeReview(result, rerunTests, run.cwd, (command, cwd) => this.sandbox().runCommand(command, cwd, RERUN_TIMEOUT));
				// The engine went away during the reruns: a blocker they did not prove is not downgraded.
				pauseCheck();
				step = recordReview(this.epic as EpicState, this.config, stage, story, run.id, review, this.deps.now(), role);
				let blockers = review.blockers;
				const s = story === undefined ? undefined : step.state.stories[story];
				// A panel's reviewers report one by one; once the step is decided, every failing reviewer's blockers count.
				if (agentsOf(workflowStep).length > 1 && s && s.stage !== stage) blockers = s.interrogateResults.flatMap((r) => r.review.blockers);
				setBlockers(blockers);
			} else {
				if (result !== undefined) lines.push(`The ${role} result does not match the review schema, so it counts as no result.`);
				step = recordExit(epic(), this.config, stage, story, run.id, undefined, this.deps.now());
			}
		} else {
			// An author's work must be committed before its tests, review, proof or push.
			const s = story === undefined ? undefined : epic().stories[story];
			const unchecked = story === undefined || !s || !commitsWork(epic(), stage) || result === undefined || kind === undefined || !Value.Check(schemaForResult(kind), result);
			const problem = unchecked ? undefined : await this.effects.worktreeProblem(s);
			// Committed work goes to the host repo now, so a stacked story can start from it.
			if (!unchecked && !problem && story !== undefined && s) {
				const failed = await this.effects.exportBranch(story, s);
				if (failed) lines.push(failed);
			}
			pauseCheck();
			step =
				problem && story !== undefined
					? recordUncommitted(epic(), this.config, stage, story, run.id, problem)
					: recordExit(epic(), this.config, stage, story, run.id, result === undefined ? undefined : { stage, data: result }, this.deps.now());
		}
		return step;
	}

	// ---- what next ----

	private board(): Board {
		return { state: this.epic as EpicState, config: this.config, auto: this.auto(), mergedPrs: this.mergedPrs, roleRuns: this.roleRuns };
	}

	/** A read-only look at the epic for the dashboard. Undefined without an active epic. */
	snapshot(): Omit<Board, "roleRuns"> | undefined {
		if (this.readOnly()) this.reread();
		return this.epic ? this.board() : undefined;
	}

	/** What the orchestrator can spawn now, what waits, and why. */
	next(): string {
		return this.epic ? nextSteps(this.board()) : "";
	}

	// ---- the epic tool ----

	async epicTool(params: EpicToolParams, ctx: ExtensionContext): Promise<string> {
		const root = this.root(ctx.cwd);
		if (!root) return "The epic tool needs a git repository: the epic lives in its main checkout.";
		let roles: Map<string, Role>;
		try {
			roles = this.settings().roles;
		} catch (error) {
			const refused = params.action === "start" ? "Refused: no epic was started. " : "";
			return `${refused}pstack configuration error: ${errorText(error)}`;
		}
		const elsewhere = this.epic && !this.ownsEpic() ? drivenElsewhere(this.epic) : undefined;
		switch (params.action) {
			case "start":
				if (elsewhere) return elsewhere;
				// The epic takes the session's sandbox as its mode for good, so it waits for the choice under way.
				if (this.choosing) await this.choosing;
				return this.startEpic(root, params, new Set(roles.keys()));
			case "status": {
				if (elsewhere) this.reread();
				if (!this.epic) return "No active epic.";
				const status = epicStatus(this.epic, this.config, epicDir(root, this.epic.slug), this.auto(), this.next(), root);
				return elsewhere ? `${elsewhere}\n${status}` : status;
			}
			case "flag_risky": {
				if (!this.epic) return "No active epic.";
				if (elsewhere) return elsewhere;
				if (params.story === undefined || params.risky === undefined) return "flag_risky needs story and risky.";
				let flagged: { notes: string[]; saved: boolean };
				try {
					flagged = this.save(setRisky(this.epic, params.story, params.risky));
				} catch (error) {
					return errorText(error);
				}
				if (!flagged.saved) return flagged.notes.join("\n");
				if (!params.risky) return `Story ${params.story} is no longer flagged risky.`;
				const size = this.epic.size;
				const risky = this.epic.steps.story.filter((step) => step.when === "risky" && appliesTo(step, size, true));
				if (risky.length === 0) return `Story ${params.story} is flagged risky. This epic's workflow has no risky-only step for a ${size} change, so nothing changes.`;
				return `Story ${params.story} is flagged risky, so it also runs ${risky.map((step) => `${step.id} (${agentsOf(step).join(" and ")})`).join(", ")}.`;
			}
		}
	}

	private startEpic(root: string, params: EpicToolParams, roles: ReadonlySet<string>): string {
		if (!params.name?.trim() || !params.size) return "epic start needs name and size (tiny, small or epic).";
		const { steps } = this.config;
		if (params.size === "epic" && !steps.project.some((step) => step.kind === "split" && appliesTo(step, "epic", false))) {
			return "This workflow has no split step, so it runs tiny and small changes only.";
		}
		// While an epic is active the file's steps load unchecked; a new epic takes only steps that pass every rule.
		const invalid = workflowProblems(steps);
		if (invalid.length > 0) return `Refused: no epic was started. The workflow does not load: ${invalid.join("; ")}.`;
		const problems = agentProblems(steps, roles);
		if (problems.length > 0) return `Refused: the workflow names agents with no role file, so no epic was started: ${problems.join("; ")}.`;
		const active = this.epic && this.epic.phase !== "done" ? this.epic : loadActiveEpic(root).epic;
		if (active) {
			return `Refused: epic "${active.name}" (${active.slug}) is still active, at ${active.phase}. One epic per repository at a time: finish it, or ask the user to drop its stories.`;
		}
		this.noticeLost();
		const refused = sessionSandboxProblem(this.chosen, this.config.requireIsolation);
		if (refused) return `Refused: no epic was started. ${refused}`;
		// The epic keeps the session's sandbox for good: a container epic's work lives in its engine's volume.
		const state = startEpic(params.name.trim(), params.size, this.deps.now(), this.config.steps, this.chosen.sandbox.mode, this.chosen.engine);
		if (existsSync(epicDir(root, state.slug))) return `Refused: an epic named ${state.slug} already exists in ${epicDir(root, state.slug)}. Pick another name.`;
		ensureExcluded(root);
		// A new epic is this window's from the start: claiming it is no takeover.
		this.drives = state.slug;
		if (!this.owns(state.slug)) return `Refused: no epic was started. ${drivenElsewhere(state)}.`;
		const started = this.save(state);
		if (!started.saved) return `Refused: no epic was started. ${started.notes.join(" ")}`;
		const notes = started.notes;
		const sizeNote: Record<EpicSize, string> = {
			tiny: "Story s1 starts at code: no plan, no proof, no approval.",
			small: "Story s1 starts at the implementation plan; after its review, report it and wait for /approve.",
			epic: "It starts with the spec.",
		};
		return [`Started epic "${state.name}" (${state.slug}), size ${state.size}. ${sizeNote[state.size]}`, `Its folder: ${epicDir(root, state.slug)}.`, ...notes, this.next()].join("\n");
	}

	// ---- commands ----

	private requireEpic(ctx: ExtensionContext): EpicState | undefined {
		this.root(ctx.cwd);
		try {
			this.settings();
		} catch (error) {
			ctx.ui.notify(`pstack configuration error: ${errorText(error)}`, "error");
			return undefined;
		}
		if (!this.epic) ctx.ui.notify("No active epic.", "warning");
		else if (!this.ownsEpic()) {
			ctx.ui.notify(drivenElsewhere(this.epic), "warning");
			return undefined;
		}
		return this.epic;
	}

	approveCommand(ctx: ExtensionContext): void {
		const state = this.requireEpic(ctx);
		if (!state) return;
		let result: { notes: string[]; saved: boolean };
		try {
			result = this.save(approve(state, this.config));
		} catch (error) {
			ctx.ui.notify(errorText(error), "warning");
			return;
		}
		const { notes, saved } = result;
		if (!saved) {
			ctx.ui.notify(notes.join("\n"), "warning");
			return;
		}
		ctx.ui.notify(`Approved "${state.name}".`, "info");
		void this.followUp(Promise.resolve(notes), `The user approved the plan with /approve; the epic is at ${this.epic?.phase}.`);
	}

	/** The extension's line under the plan question: what Approve starts. None when no plan awaits approval. */
	planLine(): string | undefined {
		const state = this.epic;
		if (state?.phase !== "awaiting-approval") return undefined;
		return `Approve starts epic "${state.slug}" (${Object.keys(state.stories).length} stories).`;
	}

	/** The user picked Approve in ask_user: approves a plan awaiting approval. Lines for the orchestrator; none when nothing awaits it. */
	approvedByUser(): string[] {
		if (this.epic?.phase !== "awaiting-approval") return [];
		if (!this.ownsEpic()) return [drivenElsewhere(this.epic)];
		try {
			this.settings();
			const { notes, saved } = this.save(approve(this.epic, this.config));
			if (!saved) return notes;
			return [`pstack: the user picked Approve, so the plan is approved; the epic is at ${this.epic.phase}.`, ...notes, this.next()].filter(Boolean);
		} catch (error) {
			return [`pstack could not approve the plan: ${errorText(error)}`];
		}
	}

	/** The line under a curator question: what its Apply changes. */
	curatorNote(role: string): string | undefined {
		return this.effects.curatorNote(role);
	}

	/** The user picked Apply on a curator question. Lines for the orchestrator. */
	applyCuratorEdit(role: string): string[] {
		if (this.epic && !this.ownsEpic()) return [drivenElsewhere(this.epic)];
		return this.effects.applyCuratorEdit(role);
	}

	autoCommand(args: string, ctx: ExtensionContext): void {
		const wanted = args.trim().toLowerCase();
		if (wanted !== "on" && wanted !== "off") {
			ctx.ui.notify(`Auto mode is ${this.auto() ? "on" : "off"}. Use /auto on or /auto off.`, "info");
			return;
		}
		this.root(ctx.cwd);
		if (this.epic && !this.ownsEpic()) {
			ctx.ui.notify(drivenElsewhere(this.epic), "warning");
			return;
		}
		this.autoOverride = wanted === "on";
		this.changed();
		ctx.ui.notify(`pstack auto mode ${wanted}: ${wanted === "on" ? "approval and curator confirmation are skipped. Loop limits still stop stories, and nothing merges." : "the plan waits for /approve."}`, "info");
		if (this.epic && this.autoOverride && this.epic.phase === "awaiting-approval") {
			const { notes, saved } = this.save(this.epic);
			if (!saved) ctx.ui.notify(notes.join("\n"), "warning");
			else if (notes.length > 0) void this.followUp(Promise.resolve(notes), "The user turned auto mode on with /auto on.");
		}
	}

	orchestratorCommand(args: string, ctx: ExtensionContext): void {
		const wanted = args.trim().toLowerCase();
		if (wanted !== "on" && wanted !== "off") {
			ctx.ui.notify(`Orchestrator mode is ${this.mode ? "on" : "off"}. Use /orchestrator on or /orchestrator off.`, "info");
			return;
		}
		this.setMode(wanted === "on");
		ctx.ui.notify(wanted === "on" ? "Orchestrator mode on: only read-only tools, bash that does not write, pstack's tools and orchestratorAllowTools stay." : "Orchestrator mode off: this session has all its tools again.", "info");
	}

	async storyCommand(args: string, ctx: ExtensionContext): Promise<void> {
		const usage = "Use /story <id> pass, /story <id> retry [n] or /story <id> drop (id spec for the spec loop).";
		const [id, action, count, ...rest] = args.trim().split(/\s+/);
		if (!id || (action !== "pass" && action !== "retry" && action !== "drop") || rest.length > 0 || (count !== undefined && action !== "retry")) {
			ctx.ui.notify(usage, "warning");
			return;
		}
		const state = this.requireEpic(ctx);
		if (!state) return;
		const before = storyOf(state, id);
		if (action === "retry" && before && findStep(state.steps, before.stage)?.kind === "pr" && (!before.prUrl || before.draft)) {
			// The story passed every stage but its PR failed to open (or to leave draft): try the PR again.
			ctx.ui.notify(`Story ${id}: trying its PR again.`, "info");
			void this.followUp(this.effects.apply([{ type: "open-pr", story: id, draft: false }]), `The user ran /story ${args.trim()}.`);
			return;
		}
		if (action === "drop" && before && !this.auto() && !ctx.hasUI) {
			ctx.ui.notify(`Dropping story ${id} closes its PR and issue and removes its worktree, and needs the user's confirmation. Without a UI, turn auto mode on first (/auto on).`, "warning");
			return;
		}
		if (action === "drop" && before && !this.auto()) {
			const ok = await ctx.ui.confirm(
				`Drop story ${id}?`,
				"This closes its PR and issue, removes its worktree and local branch, stops its subagents, and blocks the stories that depend on it.",
			);
			if (!ok) return;
		}
		let step: Step;
		try {
			step = storyCommand(state, this.config, id, action, count === undefined ? 1 : Number(count));
		} catch (error) {
			ctx.ui.notify(errorText(error), "warning");
			return;
		}
		// Asked afresh: the window may have lost the epic while the user answered.
		const { notes, saved } = this.save(step.state);
		if (!saved) {
			ctx.ui.notify(`/story ${args.trim()}: ${notes.join(" ")}`, "warning");
			return;
		}
		ctx.ui.notify(`/story ${args.trim()}: done.`, "info");
		const cleanup = action === "drop" && before ? this.drop(id, before) : Promise.resolve([]);
		const work = cleanup.then(async (lines) => [...notes, ...lines, ...(await this.effects.apply(step.effects))]);
		void this.followUp(work, `The user ran /story ${args.trim()}.`);
	}

	/** Stops a dropped story's subagents and waits for them to exit (up to 10 s), then cleans up its PR, issue, worktree and branch. */
	private async drop(id: string, s: StoryState): Promise<string[]> {
		const lines: string[] = [];
		const exits: Promise<unknown>[] = [];
		for (const [runId, meta] of this.roleRuns) {
			if (meta.story !== id || !this.manager.stop(runId)) continue;
			lines.push(`Stopped ${runId} (${meta.role}).`);
			const run = this.manager.get(runId);
			if (run) exits.push(run.done);
		}
		if (exits.length > 0 && !(await within(Promise.all(exits), DROP_WAIT))) {
			lines.push(`A stopped subagent had not exited after ${DROP_WAIT / 1000} s; its worktree is removed anyway.`);
		}
		return [...lines, ...(await this.effects.cleanupDropped(s))];
	}

	replanCommand(args: string, ctx: ExtensionContext): void {
		const to = args.trim().toLowerCase();
		const state = this.requireEpic(ctx);
		if (!state) return;
		const targets = replanTargets(state.steps);
		if (!targets.includes(to)) {
			const use = targets.length > 0 ? `Use ${targets.map((id) => `/replan ${id}`).join(" or ")}, while the plan awaits approval.` : "This epic's workflow has no spec or split step before approval to go back to.";
			ctx.ui.notify(use, "warning");
			return;
		}
		let result: { notes: string[]; saved: boolean };
		try {
			result = this.save(replan(state, to));
		} catch (error) {
			ctx.ui.notify(errorText(error), "warning");
			return;
		}
		if (!result.saved) {
			ctx.ui.notify(result.notes.join("\n"), "warning");
			return;
		}
		ctx.ui.notify(`The epic is back at ${to}.`, "info");
		void this.followUp(Promise.resolve([]), `The user sent the plan back to ${to} with /replan; its stories are cleared.`);
	}

	// ---- PR states ----

	/** Story PRs for the PR watcher. A merge can let a story with several dependencies start. */
	prWatch(): ExtraPrs {
		return {
			urls: () => (this.epic ? Object.values(this.epic.stories).flatMap((s) => (s.prUrl ? [s.prUrl] : [])) : []),
			onState: (url, state) => {
				if (state !== "merged" || this.mergedPrs.has(url) || !this.epic) return;
				const waiting = Object.keys(waitingOnMerge(this.epic, this.mergedPrs)).length;
				this.mergedPrs.add(url);
				// The window that drives the epic tells its orchestrator; this one only shows the merge.
				if (this.readOnly()) return;
				if (Object.keys(waitingOnMerge(this.epic, this.mergedPrs)).length < waiting) {
					void this.followUp(Promise.resolve([]), `The user merged ${url}.`);
				}
			},
		};
	}
}
