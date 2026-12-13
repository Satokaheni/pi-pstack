// Wires the epic state machine to Pi: role spawns, result routing, the epic tool, the commands and orchestrator mode. effects.ts applies the effects.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { epicStatus, extensionFacts, resolveTestCommand, rolePrompt } from "./briefs.ts";
import { Effects, type OrchestratorDeps } from "./effects.ts";
import {
	approve,
	checkSpawn,
	readyStories,
	recordExit,
	recordReview,
	recordSpawn,
	replan,
	setRisky,
	startEpic,
	storyCommand,
	storyOf,
	waitingOnMerge,
	type Effect,
	type EpicPhase,
	type EpicSize,
	type EpicState,
	type Step,
	type StoryState,
} from "./epic.ts";
import { recentLessons } from "./lessons.ts";
import { resolveRoleModel, shortModel, type ModelContext } from "./models.ts";
import { isWriteCommand, ORCHESTRATOR_REMOVED_TOOLS } from "./orchestrator-mode.ts";
import type { ExtraPrs } from "./pr-state.ts";
import { ReviewResultSchema, schemaForStage, type Finding } from "./results.ts";
import { normalizeReview } from "./review.ts";
import { configDirs, loadRoles, type Role } from "./roles.ts";
import type { SubagentManager, SubagentRun } from "./runner.ts";
import { ensureExcluded, epicDir, lessonsFile, loadActiveEpic, mainCheckoutRoot, recoverAfterRestart, saveEpic } from "./store.ts";
import { DEFAULT_WORKFLOW, loadWorkflow, type StageKey, type WorkflowConfig } from "./workflow.ts";

export interface RoleTaskParams {
	role: string;
	story?: string;
	description: string;
	prompt: string;
	model?: string;
	readonly?: boolean;
	subagent_type?: string;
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

const RERUN_TIMEOUT = 120_000;
const EPIC_STAGE: Partial<Record<EpicPhase, StageKey>> = {
	spec: "spec",
	"spec-review": "spec-review",
	split: "split",
	issues: "issues",
	curate: "curator",
};
const REMOVED: readonly string[] = ORCHESTRATOR_REMOVED_TOOLS;
const BLOCK_REASON =
	"Orchestrator mode: the main session never changes files. Delegate the change through the task tool with a role (see the orchestrate skill), or ask the user to type /orchestrator off.";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function stageOfRole(config: WorkflowConfig, role: string): StageKey | undefined {
	for (const [stage, value] of Object.entries(config.roles)) {
		if (Array.isArray(value) ? value.includes(role) : value === role) return stage as StageKey;
	}
	return undefined;
}

const roleNames = (config: WorkflowConfig, stage: StageKey): string[] => [config.roles[stage]].flat();

/** A small epic's plan runs before approval, so auto mode approves only once the plan review has passed. */
const planPending = (state: EpicState): boolean =>
	state.size === "small" && Object.values(state.stories).some((s) => s.stage === "impl" || s.stage === "impl-review");

export class Orchestrator {
	epic: EpicState | undefined;
	/** Orchestrator mode: on by default in the main session. */
	mode = true;
	private mainRoot: string | undefined;
	private config: WorkflowConfig = structuredClone(DEFAULT_WORKFLOW);
	private autoOverride: boolean | undefined;
	private removedTools: string[] = [];
	private readonly mergedPrs = new Set<string>();
	private readonly roleRuns = new Map<string, { role: string; stage: StageKey; story?: string }>();
	private ui: ExtensionContext["ui"] | undefined;
	private spawnQueue: Promise<unknown> = Promise.resolve();
	private readonly effects: Effects;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly manager: SubagentManager,
		private readonly deps: OrchestratorDeps,
		private readonly pkgDir: string,
		private readonly report: (run: SubagentRun) => string,
	) {
		this.effects = new Effects(
			{
				epic: () => this.epic,
				config: () => this.config,
				mainRoot: () => this.mainRoot as string,
				auto: () => this.auto(),
				ui: () => this.ui,
				roles: () => this.settings().roles,
				commit: (state) => this.commit(state),
			},
			deps,
			pkgDir,
		);
	}

	auto(): boolean {
		return this.autoOverride ?? this.config.autoMode;
	}

	private dirs(): string[] {
		return configDirs(this.mainRoot, this.deps.home, this.pkgDir);
	}

	/** Reads workflow.json and the role files again, so edits apply without a restart. Throws on a bad file. */
	private settings(): { config: WorkflowConfig; roles: Map<string, Role> } {
		const dirs = this.dirs();
		this.config = loadWorkflow(dirs);
		return { config: this.config, roles: loadRoles(dirs) };
	}

	private root(cwd: string): string | undefined {
		this.mainRoot = mainCheckoutRoot(cwd) ?? this.mainRoot;
		return this.mainRoot;
	}

	/** Saves the epic. In auto mode an epic awaiting approval is approved first. Returns notes for the orchestrator. */
	private commit(state: EpicState): string[] {
		const notes: string[] = [];
		if (state.phase === "awaiting-approval" && !state.approved && this.auto() && !planPending(state)) {
			state = approve(state, this.config);
			notes.push(`Auto mode approved the plan; the epic is now at ${state.phase}.`);
		}
		this.epic = state;
		saveEpic(this.mainRoot as string, state);
		return notes;
	}

	private send(text: string): void {
		this.pi.sendMessage({ customType: "pstack-epic", content: text, display: true }, { triggerTurn: true, deliverAs: "followUp" });
	}

	/** Sends one message to the orchestrator once `work` is done: its lines, then what can start next. */
	private async followUp(work: Promise<string[] | undefined>, lead?: string): Promise<void> {
		let lines: string[] | undefined;
		try {
			lines = await work;
		} catch (error) {
			lines = [`pstack could not finish recording this: ${errorText(error)}`];
		}
		if (lines === undefined) return;
		const body = [...lines, this.next()].filter(Boolean).join("\n");
		this.send(lead ? `${lead}\n\n## pstack\n${body}` : body);
	}

	// ---- session ----

	async sessionStart(ctx: ExtensionContext): Promise<void> {
		this.ui = ctx.hasUI ? ctx.ui : undefined;
		if (this.mode) this.setMode(true);
		const root = this.root(ctx.cwd);
		// A new session in the same process keeps its live runs and the epic they belong to.
		if (!root || (this.epic && this.manager.running().length > 0)) return;
		try {
			this.settings();
		} catch (error) {
			this.ui?.notify(`pstack: ${errorText(error)}`, "warning");
		}
		const { epic, skipped } = loadActiveEpic(root);
		if (skipped.length > 0) {
			this.ui?.notify(`pstack could not read these epics and skipped them: ${skipped.join(", ")}. Fix or remove their state.json in ${join(root, ".pi", "pstack", "epics")}.`, "warning");
		}
		if (!epic) {
			this.epic = undefined;
			return;
		}
		const notes = this.commit(recoverAfterRestart(epic));
		// Test runs and PRs that were due when Pi stopped are done again; no role is respawned.
		const effects: Effect[] = [];
		for (const id of epic.order) {
			const s = epic.stories[id];
			if (s.testsPending) effects.push({ type: "run-tests", story: id });
			else if (s.stage === "pr") effects.push({ type: "open-pr", story: id, draft: false });
		}
		if (effects.length > 0 || notes.length > 0) {
			void this.followUp(this.effects.apply(effects).then((lines) => [...notes, ...lines]), `Resumed epic "${epic.name}" after a restart.`);
		}
	}

	// ---- orchestrator mode ----

	setMode(on: boolean): void {
		this.mode = on;
		const active = this.pi.getActiveTools();
		if (on) {
			this.removedTools = [...new Set([...this.removedTools, ...active.filter((t) => REMOVED.includes(t))])];
			this.pi.setActiveTools(active.filter((t) => !REMOVED.includes(t)));
		} else {
			this.pi.setActiveTools([...new Set([...active, ...this.removedTools])]);
			this.removedTools = [];
		}
	}

	toolCall(event: ToolCallEvent): ToolCallEventResult | undefined {
		if (!this.mode) return undefined;
		if (REMOVED.includes(event.toolName)) return { block: true, reason: BLOCK_REASON };
		if (event.toolName === "bash" || event.toolName === "powershell") {
			if (isWriteCommand(String(event.input.command ?? ""))) return { block: true, reason: BLOCK_REASON };
		}
		return undefined;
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

	/** Checks a role spawn and starts it. Spawns run one at a time, so two calls cannot both pass the same check. */
	private async spawnRole(params: RoleTaskParams, ctx: Ctx): Promise<string | { run: SubagentRun; started: string }> {
		const given = (["model", "readonly", "subagent_type"] as const).filter((key) => params[key] !== undefined);
		if (given.length > 0) {
			return `A task with role takes no ${given.join(", ")}: the role file sets the model, thinking and readonly flag. Call task again without ${given.join(" or ")}.`;
		}
		const root = this.root(ctx.cwd);
		if (!root) return "Role tasks need a git repository: the epic lives in its main checkout.";
		let settings: ReturnType<Orchestrator["settings"]>;
		try {
			settings = this.settings();
		} catch (error) {
			return `pstack configuration error: ${errorText(error)}`;
		}
		const { config, roles } = settings;
		const stage = stageOfRole(config, params.role);
		if (!stage) return `Role ${params.role} has no stage in workflow.json. Stage roles: ${Object.values(config.roles).flat().join(", ")}.`;
		const role = roles.get(params.role);
		if (!role) return `No role file defines ${params.role}. Looked in ${this.dirs().map((dir) => join(dir, "agents")).join(", ")}.`;
		let choice: ReturnType<typeof resolveRoleModel>;
		try {
			choice = resolveRoleModel(role, ctx);
		} catch (error) {
			return errorText(error);
		}
		if (!this.epic) return "No active epic. Run the epic tool with action start first.";

		const notes = this.epic.phase === "awaiting-approval" ? this.commit(this.epic) : [];
		const story = params.story;
		const check = checkSpawn(this.epic, config, stage, story, this.auto());
		if (!check.ok) return [...notes, check.reason].join("\n");
		const extra = this.spawnProblem(stage, story, role.name);
		if (extra) return [...notes, extra].join("\n");

		const id = this.manager.reserveId();
		let worktree: { branch: string; dir: string; base: string } | undefined;
		const s = story === undefined ? undefined : this.epic.stories[story];
		if (story !== undefined && s?.worktree && s.branch) worktree = { branch: s.branch, dir: s.worktree, base: s.base ?? "" };
		else if (story !== undefined && s) {
			try {
				worktree = await this.makeWorktree(story, s, id);
			} catch (error) {
				return `Could not create the worktree for story ${story}: ${errorText(error)}`;
			}
			// A run that ended while git worked may have changed the epic (a dependency dropped, say).
			const again = checkSpawn(this.epic, config, stage, story, this.auto());
			if (!again.ok) return again.reason;
		}

		const state = recordSpawn(this.epic, stage, story, id);
		if (story !== undefined && worktree) Object.assign(state.stories[story], { worktree: worktree.dir, branch: worktree.branch, base: worktree.base });
		const spawned = story === undefined ? undefined : state.stories[story];
		const testCommand = spawned ? resolveTestCommand(config, spawned, spawned.worktree) : undefined;
		if (stage === "proof" && story !== undefined) mkdirSync(join(epicDir(root, state.slug), "proof", story), { recursive: true });
		if (stage === "impl") mkdirSync(join(epicDir(root, state.slug), "plans"), { recursive: true });
		const facts = extensionFacts({
			state,
			config,
			mainRoot: root,
			stage,
			story,
			testCommand,
			lessonsPath: lessonsFile(root),
			roleFiles: [...roles.values()].map((r) => r.source),
			userAgentsDir: this.effects.userAgentsDir(),
		});
		const lessons = role.kind === "author" ? recentLessons(lessonsFile(root), role.name, config.lessonsPerBrief) : "";
		const background = (params.run_in_background ?? true) && ctx.hasUI;
		const run = this.manager.start(id, {
			label: params.description,
			agent: role.name,
			prompt: `${params.prompt}\n\n${facts}`,
			cwd: worktree?.dir ?? root,
			model: choice.model,
			thinking: choice.thinking,
			modelNote: choice.note,
			readonly: role.readonly,
			background,
			agentPrompt: rolePrompt(role, this.pkgDir, lessons),
			worktree: worktree && { branch: worktree.branch, dir: worktree.dir },
			depth: 0,
			env: { PSTACK_ROLE: role.name, PSTACK_STAGE: stage, PSTACK_STORY: story ?? "" },
			role: role.name,
			story,
			stage,
		});
		this.roleRuns.set(id, { role: role.name, stage, story });
		notes.push(...this.commit(state));

		const what = `${role.name} (${stage}${story === undefined ? "" : `, story ${story}`})`;
		const where = worktree ? ` in ${worktree.dir} on branch ${worktree.branch}` : "";
		const after = background ? " Its report and what to spawn next arrive as a message when it finishes." : "";
		const started = `Started subagent ${id} "${params.description}" as ${what} on ${shortModel(choice.model, choice.thinking) || "the default model"}${where}.${after}`;
		return { run, started: [...notes, started].join("\n") };
	}

	/** Spawn refusals beyond `checkSpawn`: dependencies not merged yet, and one live run per interrogator role. */
	private spawnProblem(stage: StageKey, story: string | undefined, role: string): string | undefined {
		const state = this.epic as EpicState;
		if (story === undefined) return undefined;
		const s = state.stories[story];
		const unmerged = s.started ? undefined : waitingOnMerge(state, this.mergedPrs)[story];
		if (unmerged) return `Story ${story} depends on several stories, so it starts after the user merges their PRs: ${unmerged.join(", ")}. Nothing here merges.`;
		if (stage !== "interrogate") return undefined;
		const live = [...this.roleRuns].find(([, r]) => r.role === role && r.story === story);
		if (live) return `${role} is already running on story ${story} (${live[0]}). Wait for its result.`;
		if (s.interrogateResults.some((r) => r.role === role)) {
			return `${role} already reported on story ${story} this round. Spawn ${this.interrogatorsLeft(story).join(" and ") || "nothing: the round is decided"}.`;
		}
		return undefined;
	}

	private interrogatorsLeft(story: string): string[] {
		const s = (this.epic as EpicState).stories[story];
		const live = [...this.roleRuns.values()].filter((r) => r.story === story).map((r) => r.role);
		return this.config.roles.interrogate.filter((role) => !live.includes(role) && !s.interrogateResults.some((r) => r.role === role));
	}

	/** The story's worktree: a single dependency's branch is its base, else the default branch (fetched first). */
	private async makeWorktree(id: string, s: StoryState, runId: string): Promise<{ branch: string; dir: string; base: string }> {
		const state = this.epic as EpicState;
		const root = this.mainRoot as string;
		let base: string;
		let startPoint: string;
		const dep = s.spec.dependsOn.length === 1 ? storyOf(state, s.spec.dependsOn[0]) : undefined;
		if (dep?.branch) {
			base = dep.branch;
			startPoint = dep.branch;
		} else {
			const remote = await this.deps.exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root);
			const ref = remote.error ? "" : remote.stdout.trim();
			if (ref) {
				base = ref.replace(/^origin\//, "");
				startPoint = ref;
				// Picks up merged dependency PRs. A failed fetch leaves the last known remote branch.
				await this.deps.exec("git", ["fetch", "origin", base], root);
			} else {
				const current = await this.deps.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], root);
				base = current.error ? "" : current.stdout.trim();
				if (!base || base === "HEAD") throw new Error("origin/HEAD is not set and the main checkout has no current branch, so the base branch is unknown");
				startPoint = base;
			}
		}
		const made = this.deps.createWorktree(root, `${id} ${state.name}`, runId, startPoint);
		return { ...made, base };
	}

	// ---- results and effects ----

	/** Records a role run's result and applies the effects. Undefined when nothing needs reporting (a dropped story's run). */
	private async onExit(run: SubagentRun): Promise<string[] | undefined> {
		const meta = this.roleRuns.get(run.id);
		this.roleRuns.delete(run.id);
		if (!meta || !this.epic) return [];
		const { stage, story, role } = meta;
		const result = run.status === "stopped" ? undefined : run.result;
		const lines: string[] = [];
		let blockers: Finding[] = [];
		let step: Step;
		if (schemaForStage(stage) === ReviewResultSchema) {
			if (result !== undefined && Value.Check(ReviewResultSchema, result)) {
				const review = await normalizeReview(result, stage, run.cwd, (command, cwd) => this.deps.runCommand(command, cwd, RERUN_TIMEOUT));
				step = recordReview(this.epic, this.config, stage, story, run.id, review, this.deps.now(), role);
				blockers = review.blockers;
				const s = story === undefined ? undefined : step.state.stories[story];
				// Interrogators report one by one; once the stage is decided, every failing interrogator's blockers count.
				if (stage === "interrogate" && s && s.stage !== "interrogate") blockers = s.interrogateResults.flatMap((r) => r.review.blockers);
			} else {
				if (result !== undefined) lines.push(`The ${role} result does not match the review schema, so it counts as no result.`);
				step = recordExit(this.epic, this.config, stage, story, run.id, undefined, this.deps.now());
			}
		} else {
			step = recordExit(this.epic, this.config, stage, story, run.id, result === undefined ? undefined : { stage, data: result }, this.deps.now());
		}
		const at = story === undefined ? undefined : step.state.stories[story]?.stage;
		if (at === "dropped" || at === "blocked") {
			this.commit(step.state);
			return undefined;
		}
		lines.push(...this.commit(step.state), ...(await this.effects.apply(step.effects)));
		if (blockers.length > 0) {
			lines.push("Proven blockers, to paste into the author's brief:");
			for (const b of blockers) {
				const proof = b.command ? `\`${b.command}\`${b.excerpt ? ` printed: ${b.excerpt}` : ""}` : `${b.location ?? "?"}: ${b.change ?? "?"}`;
				lines.push(`- ${b.title} (${proof})`);
			}
		}
		return lines;
	}

	// ---- what next ----

	private busyPorts(): Set<number> {
		const state = this.epic as EpicState;
		const ports = Object.values(state.stories)
			.filter((s) => s.stage === "proof" && s.running.length > 0)
			.flatMap((s) => s.plan?.ports ?? []);
		return new Set(ports);
	}

	/** What the orchestrator can spawn now, what waits, and why. */
	next(): string {
		const state = this.epic;
		if (!state) return "";
		const config = this.config;
		const auto = this.auto();
		if (state.phase === "done") return "Next: nothing. The epic is done.";
		const epicStage = EPIC_STAGE[state.phase];
		if (epicStage) {
			const check = checkSpawn(state, config, epicStage, undefined, auto);
			return check.ok ? `Next: spawn ${roleNames(config, epicStage).join(" and ")} (${epicStage}).` : `Next: ${check.reason}`;
		}
		const items: string[] = [];
		for (const id of readyStories(state, config, this.mergedPrs, this.busyPorts(), auto)) {
			const stage = state.stories[id].stage as StageKey;
			const roles = stage === "interrogate" ? this.interrogatorsLeft(id) : roleNames(config, stage);
			items.push(`story ${id}: spawn ${roles.join(" and ")} (${stage})`);
		}
		for (const [id, urls] of Object.entries(waitingOnMerge(state, this.mergedPrs))) items.push(`story ${id} waits for the user to merge ${urls.join(", ")}`);
		for (const id of state.order) {
			const s = state.stories[id];
			if (s.testsPending) items.push(`story ${id}: tests running`);
			if (s.running.length > 0) items.push(`story ${id}: ${s.stage} running (${s.running.join(", ")})`);
			if (s.stage === "stuck") items.push(`story ${id} is stuck: ${s.stuckReason ?? "a loop hit its limit"}`);
		}
		if (state.phase === "awaiting-approval" && !state.approved && !auto && !planPending(state)) items.push("the plan waits for the user to type /approve");
		if (items.length === 0) return "Next: nothing can start now.";
		return ["Next:", ...items.map((item) => `- ${item}`)].join("\n");
	}

	// ---- the epic tool ----

	epicTool(params: EpicToolParams, ctx: ExtensionContext): string {
		const root = this.root(ctx.cwd);
		if (!root) return "The epic tool needs a git repository: the epic lives in its main checkout.";
		try {
			this.settings();
		} catch (error) {
			return `pstack configuration error: ${errorText(error)}`;
		}
		switch (params.action) {
			case "start":
				return this.startEpic(root, params);
			case "status":
				return this.epic ? epicStatus(this.epic, this.config, epicDir(root, this.epic.slug), this.auto(), this.next()) : "No active epic.";
			case "flag_risky": {
				if (!this.epic) return "No active epic.";
				if (params.story === undefined || params.risky === undefined) return "flag_risky needs story and risky.";
				try {
					this.commit(setRisky(this.epic, params.story, params.risky));
				} catch (error) {
					return errorText(error);
				}
				if (!params.risky) return `Story ${params.story} is no longer flagged risky.`;
				const skipped = this.epic.size === "tiny" || !this.config.interrogateRisky || this.config.roles.interrogate.length === 0;
				return `Story ${params.story} is flagged risky.${skipped ? " The interrogate stage is off for this epic, so nothing changes." : ` After thermo it goes to ${this.config.roles.interrogate.join(" and ")}.`}`;
			}
		}
	}

	private startEpic(root: string, params: EpicToolParams): string {
		if (!params.name?.trim() || !params.size) return "epic start needs name and size (tiny, small or epic).";
		const active = this.epic && this.epic.phase !== "done" ? this.epic : loadActiveEpic(root).epic;
		if (active) {
			return `Refused: epic "${active.name}" (${active.slug}) is still active, at ${active.phase}. One epic per repository at a time: finish it, or ask the user to drop its stories.`;
		}
		const state = startEpic(params.name.trim(), params.size, this.deps.now());
		if (existsSync(epicDir(root, state.slug))) return `Refused: an epic named ${state.slug} already exists in ${epicDir(root, state.slug)}. Pick another name.`;
		ensureExcluded(root);
		const notes = this.commit(state);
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
		return this.epic;
	}

	approveCommand(ctx: ExtensionContext): void {
		const state = this.requireEpic(ctx);
		if (!state) return;
		let notes: string[];
		try {
			notes = this.commit(approve(state, this.config));
		} catch (error) {
			ctx.ui.notify(errorText(error), "warning");
			return;
		}
		ctx.ui.notify(`Approved "${state.name}".`, "info");
		void this.followUp(Promise.resolve(notes), `The user approved the plan with /approve; the epic is at ${this.epic?.phase}.`);
	}

	autoCommand(args: string, ctx: ExtensionContext): void {
		const wanted = args.trim().toLowerCase();
		if (wanted !== "on" && wanted !== "off") {
			ctx.ui.notify(`Auto mode is ${this.auto() ? "on" : "off"}. Use /auto on or /auto off.`, "info");
			return;
		}
		this.root(ctx.cwd);
		this.autoOverride = wanted === "on";
		ctx.ui.notify(`pstack auto mode ${wanted}: ${wanted === "on" ? "approval and curator confirmation are skipped. Loop limits still stop stories, and nothing merges." : "the plan waits for /approve."}`, "info");
		if (this.epic && this.autoOverride && this.epic.phase === "awaiting-approval") {
			const notes = this.commit(this.epic);
			if (notes.length > 0) void this.followUp(Promise.resolve(notes), "The user turned auto mode on with /auto on.");
		}
	}

	orchestratorCommand(args: string, ctx: ExtensionContext): void {
		const wanted = args.trim().toLowerCase();
		if (wanted !== "on" && wanted !== "off") {
			ctx.ui.notify(`Orchestrator mode is ${this.mode ? "on" : "off"}. Use /orchestrator on or /orchestrator off.`, "info");
			return;
		}
		this.setMode(wanted === "on");
		ctx.ui.notify(wanted === "on" ? "Orchestrator mode on: edit and write are removed, and bash commands that write files are blocked." : "Orchestrator mode off: this session can edit files again.", "info");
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
		if (action === "drop" && before && !this.auto() && ctx.hasUI) {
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
		const notes = this.commit(step.state);
		ctx.ui.notify(`/story ${args.trim()}: done.`, "info");
		const cleanup = action === "drop" && before ? this.drop(id, before) : Promise.resolve([]);
		const work = cleanup.then(async (lines) => [...notes, ...lines, ...(await this.effects.apply(step.effects))]);
		void this.followUp(work, `The user ran /story ${args.trim()}.`);
	}

	/** Stops a dropped story's subagents, then cleans up its PR, issue, worktree and branch. */
	private async drop(id: string, s: StoryState): Promise<string[]> {
		const lines: string[] = [];
		for (const [runId, meta] of this.roleRuns) {
			if (meta.story === id && this.manager.stop(runId)) lines.push(`Stopped ${runId} (${meta.role}).`);
		}
		return [...lines, ...(await this.effects.cleanupDropped(s))];
	}

	replanCommand(args: string, ctx: ExtensionContext): void {
		const to = args.trim().toLowerCase();
		if (to !== "spec" && to !== "split") {
			ctx.ui.notify("Use /replan spec or /replan split, while the plan awaits approval.", "warning");
			return;
		}
		const state = this.requireEpic(ctx);
		if (!state) return;
		try {
			this.commit(replan(state, to));
		} catch (error) {
			ctx.ui.notify(errorText(error), "warning");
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
				if (Object.keys(waitingOnMerge(this.epic, this.mergedPrs)).length < waiting) {
					void this.followUp(Promise.resolve([]), `The user merged ${url}.`);
				}
			},
		};
	}
}
