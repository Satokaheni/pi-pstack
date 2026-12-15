import { Value } from "typebox/value";
import { computeWaves, GraphError, type StorySpec } from "./graph.ts";
import type { LessonEntry } from "./lessons.ts";
import {
	schemaForResult,
	validatePlan,
	type CodeResult,
	type CuratorResult,
	type Finding,
	type IssueDraft,
	type IssuesResult,
	type PlanResult,
	type ProofResult,
	type StageResult,
	type StoriesResult,
	type TestsResult,
} from "./results.ts";
import type { NormalizedReview } from "./review.ts";
import { slugify } from "./runner.ts";
import type { Engine } from "./engine.ts";
import type { SandboxMode } from "./sandbox.ts";
import {
	agentsOf,
	appliesTo,
	counterFor,
	failTarget,
	findStep,
	phaseOf,
	preApprovalSteps,
	resultKindOf,
	roundsOf,
	type EpicSize,
	type Step as WorkflowStep,
	type Steps,
} from "./steps.ts";
import type { WorkflowConfig } from "./workflow.ts";

export type { EpicSize };

/** Round counters (keyed by counter step id) and active run ids, kept by the epic (project loops) and by each story. */
interface Track {
	rounds: Record<string, number>;
	extraRounds: Record<string, number>;
	running: string[];
	/** Ids in `running` that a restart cut off and the user has not yet resumed or dismissed. */
	cutOff?: string[];
}

export interface StoryState extends Track {
	spec: StorySpec;
	wave: number;
	/** A story step id, or done, stuck, dropped or blocked. */
	stage: string;
	/** The step that failed with `afterFix: "return"`: once its fail target passes, the story goes straight back to it. */
	fixFor?: string;
	risky: boolean;
	plan?: PlanResult;
	proof?: ProofResult;
	testCommand?: string;
	branch?: string;
	worktree?: string;
	base?: string;
	/** The commit the story's worktree started at: its authors' work is the commits after it. */
	startSha?: string;
	issue?: number;
	prUrl?: string;
	draft?: boolean;
	/** The results of the current round of a panel review step, one per reviewer role. */
	interrogateResults: { role: string; review: NormalizedReview }[];
	stuckReason?: string;
	/**
	 * For a stuck story: the counter at its limit and the step whose fail counted the last round.
	 * `tests` marks a story stuck because no test command exists: retry runs the tests again.
	 * `commit` marks an author that left its work uncommitted: retry runs that author again.
	 */
	stuckAt?: { loop: string; stage: string; tests?: true; commit?: true; noResult?: true };
	/** Runs of the current stage in a row that ended with no result. At NO_RESULT_LIMIT the story is stuck. */
	noResults?: number;
	/** Set when the first role is spawned for the story. */
	started?: boolean;
	/** The Code Writer's one send-back to the Test Writer has been used. */
	testWrongUsed?: boolean;
	/** A run-tests effect is out and its result not recorded. It survives a restart, so the tests run again rather than the Code Writer. */
	testsPending?: boolean;
	/** The story entered a check step and a run-check effect is out, its result not recorded. */
	checkPending?: boolean;
}

export interface EpicState extends Track {
	slug: string;
	name: string;
	size: EpicSize;
	/** The workflow's steps when the epic started: editing workflow.json mid-epic affects only new epics. */
	steps: Steps;
	/** The phase of a project step, awaiting-approval, running, curate or done. */
	phase: string;
	approved: boolean;
	stories: Record<string, StoryState>;
	order: string[];
	epicIssue?: number;
	createdAt: number;
	/** Where the epic's agents run, fixed when it starts: its code lives in the container's volume or on the host. Missing means plain. */
	isolation?: SandboxMode;
	/** A container epic's engine: its work is in that engine's volume, so another engine cannot run it. */
	engine?: Engine;
}

export type Effect =
	| { type: "run-tests"; story: string }
	| { type: "run-check"; story: string; step: string }
	| { type: "open-pr"; story: string; draft: boolean }
	| { type: "lessons"; entries: LessonEntry[] }
	| { type: "notify"; text: string }
	| { type: "curator-edits"; edits: CuratorResult["edits"] }
	| { type: "create-issues"; epic: IssueDraft; stories: Record<string, IssueDraft> };

export type SpawnCheck = { ok: true } | { ok: false; reason: string };

export interface Step {
	state: EpicState;
	effects: Effect[];
}

/** Runs of one story stage in a row that may end with no result before the story is stuck. */
export const NO_RESULT_LIMIT = 3;

// Exported for epic-stories.ts only; not part of the module's public API.

/** Story stages that hold no slot of `maxParallelStories`. */
export const INACTIVE = new Set<string>(["done", "stuck", "dropped", "blocked"]);

const isoDate = (now: number): string => new Date(now).toISOString().slice(0, 10);
export const notify = (text: string): Effect => ({ type: "notify", text });

/** A step of the epic's own workflow. */
export function stepOf(state: EpicState, id: string): WorkflowStep {
	const step = findStep(state.steps, id);
	if (!step) throw new Error(`${id} is not a step of this epic's workflow`);
	return step;
}

const projectIndex = (state: EpicState, id: string): number => state.steps.project.findIndex((step) => step.id === id);
const isProjectStep = (state: EpicState, id: string): boolean => projectIndex(state, id) >= 0;
const approvalIndex = (state: EpicState): number => state.steps.project.findIndex((step) => step.kind === "approval");
const isPanel = (step: WorkflowStep): boolean => agentsOf(step).length > 1;

/** The phase after the project step at `index`: the next project step that applies to the epic and runs before the stories, or running. */
export function phaseAfter(state: EpicState, index: number): string {
	const next = state.steps.project.slice(index + 1).find((step) => step.kind !== "curate" && appliesTo(step, state.size, false));
	return next ? phaseOf(next) : "running";
}

/** The project step whose agent runs in `phase`, if any. */
export function stepForPhase(state: EpicState, phase: string): WorkflowStep | undefined {
	return state.steps.project.find((step) => step.kind !== "approval" && phaseOf(step) === phase);
}

function newStory(spec: StorySpec, wave: number, stage: string): StoryState {
	return { spec, wave, stage, rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [] };
}

/** Where a new story starts: the first story step that applies to the epic. The load rules keep it from being a check, so nothing is emitted here. */
function firstStage(state: EpicState): string {
	return (state.steps.story.find((step) => appliesTo(step, state.size, false)) as WorkflowStep).id;
}

export function startEpic(name: string, size: EpicSize, now: number, steps: Steps, isolation: SandboxMode = "plain", engine?: Engine): EpicState {
	const state: EpicState = {
		slug: `${isoDate(now)}-${slugify(name)}`,
		name,
		size,
		steps: structuredClone(steps),
		phase: "running",
		approved: size === "tiny" || !steps.project.some((step) => step.kind === "approval" && appliesTo(step, size, false)),
		rounds: {},
		extraRounds: {},
		stories: {},
		order: [],
		running: [],
		createdAt: now,
		isolation,
	};
	if (isolation === "container" && engine) state.engine = engine;
	// With no project step before the stories, the epic waits at awaiting-approval, already approved (a tiny epic), and its first spawn moves it on.
	const first = phaseAfter(state, -1);
	state.phase = first === "running" ? "awaiting-approval" : first;
	if (!steps.project.some((step) => step.kind === "split" && appliesTo(step, size, false))) {
		state.stories.s1 = newStory({ id: "s1", title: name, acceptance: [], dependsOn: [] }, 1, firstStage(state));
		state.order = ["s1"];
	}
	return state;
}

const roleName = (state: EpicState, id: string): string => agentsOf(stepOf(state, id)).join(", ");

/** A step as the orchestrator spawns it: "code-writer (code)". */
export const who = (state: EpicState, id: string): string => `${roleName(state, id)} (${id})`;

export const limitOf = (state: EpicState, track: Track, counter: string): number =>
	roundsOf(stepOf(state, counter)) + (track.extraRounds[counter] ?? 0);

/** The step is an author's: its work must be committed before tests, review, proof or a push. */
export const commitsWork = (state: EpicState, id: string): boolean => findStep(state.steps, id)?.kind === "write";

const afterApproval = (state: EpicState): string => phaseAfter(state, approvalIndex(state));

/** The phase spawns are checked against: approval (by the user, or auto mode) opens the phase after `awaiting-approval`. */
function effectivePhase(state: EpicState, auto: boolean): string {
	if (state.phase === "awaiting-approval" && (state.approved || auto)) return afterApproval(state);
	return state.phase;
}

/** Story steps, and project steps after the approval step, wait for approval. */
const gated = (state: EpicState, id: string): boolean => !isProjectStep(state, id) || projectIndex(state, id) > approvalIndex(state);

/** A small epic's approval report is the story and its plan, so its plan step and that plan's reviews run before approval. */
const preApproval = (state: EpicState, id: string): boolean => preApprovalSteps(state.steps, state.size).includes(id);

export function expectedStage(state: EpicState, phase: string): string {
	if (phase === "running") return "a story stage";
	if (phase === "awaiting-approval") return "none until approval (/approve)";
	const step = stepForPhase(state, phase);
	return step ? who(state, step.id) : "none (the epic is done)";
}

/** "the epic is at <phase>", noting when approval is taken as given. */
function epicAt(state: EpicState, phase: string): string {
	if (phase === state.phase) return `the epic is at ${phase}`;
	return `the epic is at ${state.phase} (${state.approved ? "approved" : "auto mode treats approval as given"})`;
}

/** What a step waits on while a cut-off run is undecided. `story` is undefined for a project step. */
export function waitingOnCutOff(state: EpicState, stage: string, story: string | undefined): string {
	const role = findStep(state.steps, stage) ? roleName(state, stage) : stage;
	return `waiting on your choice for the cut-off ${role} on ${story ?? "the epic"}: run /resume-agents`;
}

const tracksOf = (state: EpicState): Track[] => [state, ...Object.values(state.stories)];

/** The user's choice for one cut-off run: continue keeps it running; dismiss also drops it, freeing its step. */
export function resolveCutOff(state: EpicState, runId: string, choice: "continue" | "dismiss"): EpicState {
	const next = structuredClone(state);
	for (const track of tracksOf(next)) {
		if (!track.cutOff?.includes(runId)) continue;
		track.cutOff = track.cutOff.filter((id) => id !== runId);
		if (track.cutOff.length === 0) delete track.cutOff;
		if (choice === "dismiss") track.running = track.running.filter((id) => id !== runId);
	}
	return next;
}

/** Dismisses every cut-off run. */
export function dismissAllCutOff(state: EpicState): EpicState {
	const next = structuredClone(state);
	for (const track of tracksOf(next)) {
		const cut = new Set(track.cutOff ?? []);
		track.running = track.running.filter((id) => !cut.has(id));
		delete track.cutOff;
	}
	return next;
}

export function storyOf(state: EpicState, id: string): StoryState | undefined {
	return Object.hasOwn(state.stories, id) ? state.stories[id] : undefined;
}

function trackOf(state: EpicState, story: string | undefined): Track | undefined {
	return story === undefined ? state : storyOf(state, story);
}

export const activeCount = (state: EpicState): number =>
	Object.values(state.stories).filter((s) => s.started && !INACTIVE.has(s.stage)).length;

/** Why a story at a pr or check step, done, stuck, dropped or blocked runs no role. */
function restingReason(state: EpicState, s: StoryState, id: string): string | undefined {
	switch (findStep(state.steps, s.stage)?.kind) {
		case "pr":
			return `Story ${id} passed every stage: the extension opens its PR, and no role runs.`;
		case "check":
			return `Story ${id} is at the ${s.stage} check: the extension runs it, and no role runs.`;
	}
	switch (s.stage) {
		case "done":
			return `Story ${id} is done (PR ${s.prUrl ?? "unknown"}).`;
		case "stuck":
			return `Story ${id} is stuck: ${s.stuckReason ?? "a loop hit its limit"}. Report it to the user, who can run /story ${id} retry [n], /story ${id} pass or /story ${id} drop.`;
		case "dropped":
			return `Story ${id} was dropped.`;
		case "blocked":
			return `Story ${id} is blocked because a story it depends on was dropped. The user can drop it (/story ${id} drop) or re-plan it.`;
		default:
			return undefined;
	}
}

/** Checks for a story step once the stage itself matches. */
function storySpawnProblem(state: EpicState, config: WorkflowConfig, step: WorkflowStep, id: string, s: StoryState): string | undefined {
	if (s.testsPending) return `Story ${id} is waiting for its test run to finish.`;
	if (s.checkPending) return `Story ${id} is waiting for its ${s.stage} check to finish.`;
	const slots = isPanel(step) ? agentsOf(step).length - s.interrogateResults.length : 1;
	if (s.running.length >= slots) return `Story ${id} already has ${step.id} running (${s.running.join(", ")}).`;

	// After a fix, the work at the fail target also counts against the counter of the step that asked for it.
	const counters = [counterFor(state.steps, step.id), s.fixFor && step.id === failTarget(state.steps, s.fixFor) ? counterFor(state.steps, s.fixFor) : undefined];
	for (const counter of counters) {
		if (counter && (s.rounds[counter] ?? 0) >= limitOf(state, s, counter)) {
			return `Story ${id}'s ${counter} loop is at its limit (${s.rounds[counter]} of ${limitOf(state, s, counter)} rounds). Report it to the user, who can run /story ${id} retry [n], /story ${id} pass or /story ${id} drop.`;
		}
	}

	if (!s.started) {
		const waiting = s.spec.dependsOn.filter((dep) => storyOf(state, dep)?.stage !== "done");
		if (waiting.length > 0) return `Story ${id} waits for ${waiting.join(", ")} to be done.`;
		if (activeCount(state) >= config.maxParallelStories) {
			return `Story ${id} waits: ${config.maxParallelStories} stories are already running (maxParallelStories).`;
		}
	}

	if (step.kind === "proof") {
		const ports = new Set(s.plan?.ports ?? []);
		for (const other of state.order) {
			const o = state.stories[other];
			const proving = other !== id && findStep(state.steps, o.stage)?.kind === "proof" && o.running.length > 0;
			const shared = proving ? (o.plan?.ports ?? []).filter((p) => ports.has(p)) : [];
			if (shared.length > 0) return `Story ${id}'s proof needs port ${shared.join(", ")}, which story ${other}'s proof is using. Wait for it to finish.`;
		}
	}
	return undefined;
}

export function checkSpawn(state: EpicState, config: WorkflowConfig, stage: string, story: string | undefined, auto: boolean): SpawnCheck {
	const refuse = (reason: string): SpawnCheck => ({ ok: false, reason });
	const step = findStep(state.steps, stage);
	if (!step) return refuse(`${stage} is not a step of this epic's workflow.`);
	const role = who(state, stage);
	const phase = effectivePhase(state, auto);
	const early = state.phase === "awaiting-approval" && preApproval(state, stage);
	if (gated(state, stage) && phase === "awaiting-approval" && !early) {
		return refuse(`${role} waits for approval: the epic is awaiting approval. Ask the user to run /approve, or turn on auto mode (/auto on).`);
	}

	if (isProjectStep(state, stage)) {
		if (story !== undefined) return refuse(`${role} is an epic stage and takes no story.`);
		const current = stepForPhase(state, phase);
		const counter = current && counterFor(state.steps, current.id);
		if (counter && (state.rounds[counter] ?? 0) >= limitOf(state, state, counter)) {
			return refuse(`The ${counter} loop is stuck after ${state.rounds[counter]} failing rounds. Report the disagreement to the user, who can run /story ${counter} retry [n] or /story ${counter} pass.`);
		}
		if (phaseOf(step) !== phase) return refuse(`${role} is out of order: ${epicAt(state, phase)}, so the next stage is ${expectedStage(state, phase)}.`);
		if (state.cutOff?.length) return refuse(waitingOnCutOff(state, stage, undefined));
		if (state.running.length > 0) return refuse(`${role} is already running (${state.running.join(", ")}).`);
		return { ok: true };
	}

	if (phase !== "running" && !early) {
		return refuse(`${role} is a story stage, but ${epicAt(state, phase)}, so the next stage is ${expectedStage(state, phase)}.`);
	}
	if (story === undefined) return refuse(`${role} needs a story id.`);
	const s = storyOf(state, story);
	if (!s) return refuse(`Unknown story ${story}. Stories: ${state.order.join(", ")}.`);
	if (s.cutOff?.length) return refuse(waitingOnCutOff(state, findStep(state.steps, s.stage) && agentsOf(stepOf(state, s.stage)).length > 0 ? s.stage : stage, story));
	const resting = restingReason(state, s, story);
	if (resting) return refuse(resting);
	if (s.stage !== stage) {
		return refuse(`${role} is out of order: story ${story} is at ${s.stage}, so spawn ${who(state, s.stage)} next.`);
	}
	const problem = storySpawnProblem(state, config, step, story, s);
	return problem ? refuse(problem) : { ok: true };
}

/** Records a run that `checkSpawn` allowed. A spawn past `awaiting-approval` (auto mode, or a pre-approved tiny epic) moves the phase on. */
export function recordSpawn(state: EpicState, stage: string, story: string | undefined, runId: string): EpicState {
	const draft = structuredClone(state);
	if (draft.phase === "awaiting-approval" && !preApproval(draft, stage)) {
		draft.phase = isProjectStep(draft, stage) ? phaseOf(stepOf(draft, stage)) : "running";
	}
	const track = trackOf(draft, story);
	if (!track) throw new Error(`Unknown story ${story}`);
	track.running.push(runId);
	if (story !== undefined) (track as StoryState).started = true;
	return draft;
}

/** The input unchanged (as a copy) when `runId` is not one of the track's active runs; otherwise undefined. */
function unknownRun(state: EpicState, story: string | undefined, runId: string): Step | undefined {
	return trackOf(state, story)?.running.includes(runId) ? undefined : { state: structuredClone(state), effects: [] };
}

function finishRun(state: EpicState, story: string | undefined, runId: string): EpicState {
	const draft = structuredClone(state);
	const track = trackOf(draft, story) as Track;
	track.running = track.running.filter((id) => id !== runId);
	return draft;
}

/** Why a result for this step cannot be applied now, if it cannot. */
function staleReason(state: EpicState, stage: string, story: string | undefined): string | undefined {
	if (isProjectStep(state, stage)) return phaseOf(stepOf(state, stage)) === state.phase ? undefined : `the epic is at ${state.phase}`;
	const at = story === undefined ? undefined : storyOf(state, story)?.stage;
	const open = state.phase === "running" || (state.phase === "awaiting-approval" && preApproval(state, stage));
	return open && at === stage ? undefined : `story ${story} is at ${at ?? "nothing"} and the epic at ${state.phase}`;
}

/** Puts the epic (for a project step) or the story (for a story step) at step `id`. */
function moveTo(draft: EpicState, story: string | undefined, id: string): void {
	if (story === undefined) draft.phase = phaseOf(stepOf(draft, id));
	else draft.stories[story].stage = id;
}

function label(stage: string, story: string | undefined): string {
	return story === undefined ? stage : `${stage} (story ${story})`;
}

/** A tiny story has no plan. A none plan skips the proof only with its reason. */
export const proofSkipped = (step: WorkflowStep, s: StoryState): boolean =>
	step.kind === "proof" && (!s.plan || (s.plan.proofMethod === "none" && s.plan.proofDetail.trim() !== ""));

/** Moves the story to the first story step from `index` on that runs for it. Reaching a check starts it; reaching the pr step opens the PR. */
function enterFrom(draft: EpicState, id: string, index: number): Effect[] {
	const s = draft.stories[id];
	// The pr step runs for every story, so the walk always ends on a step.
	const step = draft.steps.story.slice(index).find((st) => appliesTo(st, draft.size, s.risky) && !proofSkipped(st, s)) as WorkflowStep;
	s.stage = step.id;
	if (isPanel(step)) s.interrogateResults = [];
	if (step.kind === "check") {
		return startCheck(draft, id, step.id);
	}
	return step.kind === "pr" ? [{ type: "open-pr", story: id, draft: false }] : [];
}

/** A story saved at its proof step whose plan was gated to none: it moves past the proof as it would on entry. */
export function skipGatedProof(draft: EpicState, id: string): void {
	const s = draft.stories[id];
	const step = findStep(draft.steps, s.stage);
	if (step && proofSkipped(step, s)) passFrom(draft, id, step.id);
}

const storyIndex = (state: EpicState, id: string): number => state.steps.story.findIndex((step) => step.id === id);

/** The story passed `stage`. After a fix, passing the fail target (and its test run) returns to the step that asked for the fix. */
export function passFrom(draft: EpicState, id: string, stage: string): Effect[] {
	const s = draft.stories[id];
	const back = s.fixFor;
	if (back && stage === failTarget(draft.steps, back)) {
		delete s.fixFor;
		return enterFrom(draft, id, storyIndex(draft, back));
	}
	return enterFrom(draft, id, storyIndex(draft, stage) + 1);
}

export function startCheck(draft: EpicState, id: string, step: string): Effect[] {
	draft.stories[id].checkPending = true;
	return [{ type: "run-check", story: id, step }];
}

export function startTests(draft: EpicState, id: string): Effect[] {
	draft.stories[id].testsPending = true;
	return [{ type: "run-tests", story: id }];
}

/** A write step's work is in: its tests run when it is tested, otherwise the story moves on. */
export function afterWrite(draft: EpicState, id: string, stage: string): Effect[] {
	return stepOf(draft, stage).tested ? startTests(draft, id) : passFrom(draft, id, stage);
}

/**
 * A failed round at step `at`: counts a round of `counterFor(at)`, then sends the work to `failTarget(at)`.
 * At the limit a story becomes stuck (draft PR plus a notify); the epic stays at the review step.
 */
function failRound(draft: EpicState, story: string | undefined, at: string, headline: string, entries: LessonEntry[] = []): Effect[] {
	const target = failTarget(draft.steps, at);
	const counter = counterFor(draft.steps, at);
	const effects: Effect[] = entries.length > 0 ? [{ type: "lessons", entries }] : [];
	const track = trackOf(draft, story) as Track;
	const round = (track.rounds[counter] ?? 0) + 1;
	track.rounds[counter] = round;
	const limit = limitOf(draft, track, counter);
	if (round < limit) {
		moveTo(draft, story, target);
		if (story !== undefined && stepOf(draft, at).afterFix === "return") draft.stories[story].fixFor = at;
		effects.push(notify(`${headline} Round ${round} of ${limit}; spawn ${who(draft, target)} with these findings.`));
		return effects;
	}
	if (story === undefined) {
		effects.push(
			notify(
				`The ${counter} loop is stuck: ${headline} That was round ${round} of ${limit}; it stays at ${at}. Report the disagreement to the user, who can run /story ${counter} retry [n] or /story ${counter} pass.`,
			),
		);
		return effects;
	}
	const s = draft.stories[story];
	s.stage = "stuck";
	s.stuckAt = { loop: counter, stage: at };
	s.stuckReason = `the ${counter} loop used ${round} of ${limit} rounds. ${headline}`;
	effects.push(
		{ type: "open-pr", story, draft: true },
		notify(
			`Story ${story} is stuck: ${s.stuckReason} A draft PR opens with the work so far. Report it to the user, who can run /story ${story} retry [n], /story ${story} pass or /story ${story} drop. Other stories go on.`,
		),
	);
	return effects;
}

/**
 * Records the exit of a run whose sandbox could not be used (its engine stopped answering, say): what it did cannot be
 * checked, so it counts for nothing. No round, no no-result count; the story stays where it was.
 */
export function recordPaused(state: EpicState, stage: string, story: string | undefined, runId: string, why: string): Step {
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	const draft = finishRun(state, story, runId);
	return { state: draft, effects: [notify(`${label(stage, story)} was not recorded: ${why} Spawn ${roleName(draft, stage)} again once the epic can run.`)] };
}

/** Records the exit of a non-review run. A review run that ended without a result also comes here. */
export function recordExit(
	state: EpicState,
	config: WorkflowConfig,
	stage: string,
	story: string | undefined,
	runId: string,
	result: StageResult | undefined,
	now: number,
): Step {
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	const data: unknown = structuredClone(result?.data);
	const step = stepOf(state, stage);
	const draft = finishRun(state, story, runId);
	const what = label(stage, story);
	const s = story === undefined ? undefined : storyOf(draft, story);
	if (!result) {
		if (s?.stage === stage) {
			s.noResults = (s.noResults ?? 0) + 1;
			if (s.noResults >= NO_RESULT_LIMIT) return { state: draft, effects: stuckNoResult(draft, story as string, stage) };
		}
		const count = s?.noResults ? ` (${s.noResults} of ${NO_RESULT_LIMIT} in a row before the story is stuck)` : "";
		const text = `${what} ended with no result${count}. It stays at ${stage} and no round was used; spawn ${roleName(draft, stage)} again.`;
		return { state: draft, effects: [notify(text)] };
	}
	if (s) delete s.noResults;
	const kind = resultKindOf(step);
	if (kind === "review") throw new Error(`${stage} is a review stage: record it with recordReview`);
	if (kind === undefined) throw new Error(`${stage} is a ${step.kind} step: no role submits a result for it`);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [notify(`Ignored the ${what} result: ${stale}.`)] };
	if (result.stage !== stage) {
		return { state: draft, effects: [notify(`Ignored the ${what} result: it was submitted for stage ${result.stage}.`)] };
	}
	const schema = schemaForResult(kind);
	if (!Value.Check(schema, data)) {
		const first = Value.Errors(schema, data)[0];
		const text = `Ignored the ${what} result: it does not match the ${stage} schema at ${first?.instancePath || "/"} (${first?.message}). No round was used; spawn it again.`;
		return { state: draft, effects: [notify(text)] };
	}
	return { state: draft, effects: applyResult(draft, config, step, story as string, data) };
}

/** Applies a schema-checked result by the step's kind. `id` is the story, for story steps. */
function applyResult(draft: EpicState, config: WorkflowConfig, step: WorkflowStep, id: string, data: unknown): Effect[] {
	switch (step.kind) {
		case "split":
			return applySplit(draft, step, data as StoriesResult);
		case "issues":
			return applyIssues(draft, step, data as IssuesResult);
		case "curate":
			draft.phase = "done";
			return [{ type: "curator-edits", edits: (data as CuratorResult).edits }];
		case "plan":
			return applyPlan(draft, config, step, id, data as PlanResult);
		case "write":
			if (step.purpose === "tests") draft.stories[id].testCommand = (data as TestsResult).command;
			if ((step.purpose ?? "code") === "code") return applyCode(draft, step, id, (data as CodeResult).testWrong?.trim());
			return afterWrite(draft, id, step.id);
		case "proof":
			return applyProof(draft, step, id, data as ProofResult);
		default:
			// A spec step (review, approval, check and pr results never get here): the epic moves to its next project step.
			draft.phase = phaseAfter(draft, projectIndex(draft, step.id));
			return [];
	}
}

/**
 * An author run ended with its work uncommitted, or with no commit beyond the story's start (`detail` says which).
 * The same author runs again to commit it, which counts a round of its counter. At the limit the story is stuck, with no draft PR.
 */
export function recordUncommitted(state: EpicState, config: WorkflowConfig, stage: string, story: string, runId: string, detail: string): Step {
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	if (!commitsWork(state, stage)) throw new Error(`${stage} is not an author stage that commits`);
	const counter = counterFor(state.steps, stage);
	const draft = finishRun(state, story, runId);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [notify(`Ignored the ${label(stage, story)} result: ${stale}.`)] };
	const s = draft.stories[story];
	delete s.noResults;
	const round = (s.rounds[counter] ?? 0) + 1;
	s.rounds[counter] = round;
	const limit = limitOf(draft, s, counter);
	const what = `${roleName(draft, stage)} left ${detail} in story ${story}`;
	if (round < limit) {
		return { state: draft, effects: [notify(`${what}. Round ${round} of ${limit}; spawn ${who(draft, stage)} again with: commit your work, and delete build or test output or add it to .gitignore: ${detail}.`)] };
	}
	s.stage = "stuck";
	s.stuckAt = { loop: counter, stage, commit: true };
	s.stuckReason = `the ${counter} loop used ${round} of ${limit} rounds. ${what}.`;
	const text = `Story ${story} is stuck: ${s.stuckReason} No draft PR opens from an uncommitted tree. Report it to the user, who can run /story ${story} retry [n], /story ${story} pass or /story ${story} drop.`;
	return { state: draft, effects: [notify(text)] };
}

/** The story's runs at `stage` ended with no result NO_RESULT_LIMIT times in a row: it is stuck, with no draft PR. */
function stuckNoResult(draft: EpicState, id: string, stage: string): Effect[] {
	const s = draft.stories[id];
	delete s.noResults;
	s.stage = "stuck";
	s.stuckAt = { loop: counterFor(draft.steps, stage), stage, noResult: true };
	s.stuckReason = `${roleName(draft, stage)} ended with no result ${NO_RESULT_LIMIT} times in a row at ${stage}`;
	return [
		notify(
			`Story ${id} is stuck: ${s.stuckReason}, so it never called submit_result. Report it to the user, who can run /story ${id} retry (runs it again), /story ${id} pass or /story ${id} drop.`,
		),
	];
}

function evidence(f: Finding): string {
	if (f.command) return f.excerpt ? `\`${f.command}\` output: ${f.excerpt}` : `\`${f.command}\``;
	return `${f.location ?? "?"}: ${f.change ?? "?"}`;
}

function lessonsFor(draft: EpicState, story: string | undefined, stage: string, reviewer: string, blockers: Finding[], now: number): LessonEntry[] {
	const author = roleName(draft, failTarget(draft.steps, stage));
	return blockers.map((b) => ({
		date: isoDate(now),
		epic: draft.name,
		...(story === undefined ? {} : { story }),
		author,
		reviewer,
		title: b.title,
		evidence: evidence(b),
	}));
}

const titles = (blockers: Finding[]): string => blockers.map((b) => b.title).join("; ");

/** The story passed a step. When that finishes a small epic's plan while the epic awaits approval, the plan goes to the user. */
function passStory(draft: EpicState, id: string, stage: string): Effect[] {
	const effects = passFrom(draft, id, stage);
	const early = preApprovalSteps(draft.steps, draft.size);
	if (draft.phase === "awaiting-approval" && early.includes(stage) && !early.includes(draft.stories[id].stage)) {
		const ready = stepOf(draft, stage).kind === "review" ? "passed review" : "is ready";
		effects.push(notify(`The plan for story ${id} ${ready}. Report the story and its plan summary to the user and wait for approval unless auto mode is on.`));
	}
	return effects;
}

/**
 * Records a review after normalization. A fail sends the work to its fail target, counts a round and emits lessons.
 * `role` names the reviewer; a panel step needs it, since its roles run in parallel and the step decides once each has reported.
 */
export function recordReview(
	state: EpicState,
	config: WorkflowConfig,
	stage: string,
	story: string | undefined,
	runId: string,
	normalized: NormalizedReview,
	now: number,
	role?: string,
): Step {
	const step = stepOf(state, stage);
	if (step.kind !== "review") throw new Error(`${stage} is not a review stage: record it with recordExit`);
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	const review = structuredClone(normalized);
	const draft = finishRun(state, story, runId);
	if (story !== undefined && storyOf(draft, story)) delete draft.stories[story].noResults;
	const what = label(stage, story);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [notify(`Ignored the ${what} review: ${stale}.`)] };

	const effects: Effect[] = [];
	if (review.downgraded.length > 0) {
		effects.push(notify(`${what}: recorded as notes, not blockers, because they were not proven: ${review.downgraded.join("; ")}.`));
	}
	if (isPanel(step) && story !== undefined) {
		effects.push(...recordPanel(draft, step, story, review, role, now));
		return { state: draft, effects };
	}
	if (review.verdict === "pass") {
		if (story === undefined) draft.phase = phaseAfter(draft, projectIndex(draft, stage));
		else effects.push(...passStory(draft, story, stage));
		return { state: draft, effects };
	}
	const entries = lessonsFor(draft, story, stage, roleName(draft, stage), review.blockers, now);
	effects.push(...failRound(draft, story, stage, `${what} failed. Blockers: ${titles(review.blockers)}.`, entries));
	return { state: draft, effects };
}

/** Keeps one result per panel role and decides once every role has reported: any fail fails the step. */
function recordPanel(draft: EpicState, step: WorkflowStep, id: string, review: NormalizedReview, role: string | undefined, now: number): Effect[] {
	const roles = agentsOf(step);
	if (role === undefined || !roles.includes(role)) {
		throw new Error(`The ${step.id} review needs its reviewer role, one of ${roles.join(", ")} (got ${role ?? "none"})`);
	}
	const s = draft.stories[id];
	s.interrogateResults = [...s.interrogateResults.filter((r) => r.role !== role), { role, review }];
	const missing = roles.filter((r) => !s.interrogateResults.some((x) => x.role === r));
	if (missing.length > 0) return [notify(`${step.id} (story ${id}): ${role} gave ${review.verdict}. Waiting for ${missing.join(", ")}.`)];

	const fails = s.interrogateResults.filter((r) => r.review.verdict === "fail");
	if (fails.length === 0) return passStory(draft, id, step.id);
	const entries = fails.flatMap((r) => lessonsFor(draft, id, step.id, r.role, r.review.blockers, now));
	const blockers = fails.map((r) => `${r.role}: ${titles(r.review.blockers)}`).join("; ");
	return failRound(draft, id, step.id, `${step.id} (story ${id}) failed. Blockers: ${blockers}.`, entries);
}

/** The command the extension runs for a story: the configured one, unless it is "detect", then the Test Writer's. */
export function storyTestCommand(story: StoryState, config: WorkflowConfig): string | undefined {
	return config.testCommand !== "detect" ? config.testCommand : story.testCommand;
}

/** The story cannot run its tests or check: it is stuck without a round, and `retry` runs it again. */
function stickTests(draft: EpicState, id: string, at: string, reason: string, what: string): Effect {
	const s = draft.stories[id];
	s.stage = "stuck";
	s.stuckAt = { loop: counterFor(draft.steps, at), stage: at, tests: true };
	s.stuckReason = reason;
	return notify(`Story ${id} is stuck: ${reason}. ${what} could not run, and no round was used. Report it to the user.`);
}

/**
 * Records the extension's test run for a story at a tested write step. A fail fails at that step.
 * `refused` says why the test command was not run (the remote guard): the story is stuck, as with no test command.
 */
export function recordTests(state: EpicState, config: WorkflowConfig, id: string, passed: boolean, output: string, refused?: string): Step {
	const draft = structuredClone(state);
	const s = storyOf(draft, id);
	if (!s?.testsPending) {
		return { state: draft, effects: [notify(`Ignored a test result for story ${id}: no test run was pending.`)] };
	}
	delete s.testsPending;
	const at = s.stage;
	const step = findStep(draft.steps, at);
	if (step?.kind !== "write" || !step.tested) {
		return { state: draft, effects: [notify(`Ignored a test result for story ${id}: it is at ${at} now.`)] };
	}
	if (passed && !refused) return { state: draft, effects: passFrom(draft, id, at) };
	if (refused || !storyTestCommand(s, config)) {
		return { state: draft, effects: [stickTests(draft, id, at, `${refused ?? "no test command"}: set testCommand in workflow.json, then /story ${id} retry`, "Its tests")] };
	}
	const tail = output.trim().slice(-600);
	return { state: draft, effects: failRound(draft, id, at, `The tests failed after ${at} (story ${id}). Output: ${tail}`) };
}

/**
 * Records the extension's run of a check step's command for a story. A pass enters the next step, a fail fails at the check.
 * `refused` says why the command was not run (the remote guard): the story is stuck, and no round is used.
 */
export function recordCheck(state: EpicState, config: WorkflowConfig, id: string, passed: boolean, output: string, refused?: string): Step {
	const draft = structuredClone(state);
	const s = storyOf(draft, id);
	if (!s?.checkPending) {
		return { state: draft, effects: [notify(`Ignored a check result for story ${id}: no check was pending.`)] };
	}
	delete s.checkPending;
	const at = s.stage;
	const step = findStep(draft.steps, at);
	if (step?.kind !== "check") {
		return { state: draft, effects: [notify(`Ignored a check result for story ${id}: it is at ${at} now.`)] };
	}
	if (refused) return { state: draft, effects: [stickTests(draft, id, at, `${refused}: fix the ${at} command in workflow.json, then /story ${id} retry`, `Its ${at} check`)] };
	if (passed) return { state: draft, effects: passFrom(draft, id, at) };
	const tail = output.trim().slice(-600);
	return { state: draft, effects: failRound(draft, id, at, `The ${at} check failed (story ${id}). Output: ${tail}`) };
}

function applyPlan(draft: EpicState, config: WorkflowConfig, step: WorkflowStep, id: string, plan: PlanResult): Effect[] {
	// The epic's own mode, never the session's current sandbox.
	const checked = validatePlan(plan, config, draft.isolation ?? "plain");
	const problems = checked.problems;
	draft.stories[id].plan = checked.plan;
	if (problems.length === 0) return passStory(draft, id, step.id);
	return failRound(draft, id, step.id, `The plan for story ${id} is invalid: ${problems.join("; ")}.`);
}

/** A code writer may send the story back once, through its `sendBackTo` review, when it reports a wrong test. */
function applyCode(draft: EpicState, step: WorkflowStep, id: string, testWrong: string | undefined): Effect[] {
	const s = draft.stories[id];
	const back = step.sendBackTo;
	if (!testWrong || !back) return afterWrite(draft, id, step.id);
	const review = stepOf(draft, back);
	if (!appliesTo(review, draft.size, s.risky)) {
		const why = appliesTo(review, draft.size, true) ? "a story that isn't flagged risky" : `a ${draft.size} epic`;
		const text = `Story ${id}: the Code Writer says a test is wrong (${testWrong}), but ${back} doesn't run for ${why}, so the tests run as they are.`;
		return [notify(text), ...afterWrite(draft, id, step.id)];
	}
	if (s.testWrongUsed) {
		const text = `Story ${id}: the Code Writer says a test is wrong (${testWrong}), but its one send-back to the Test Writer is used, so the tests run as they are and a fail counts a ${counterFor(draft.steps, step.id)} round.`;
		return [notify(text), ...afterWrite(draft, id, step.id)];
	}
	s.testWrongUsed = true;
	return failRound(draft, id, back, `Story ${id} goes back to the ${failTarget(draft.steps, back)}: the Code Writer says a test is wrong: ${testWrong}.`);
}

/** Why an `ok` proof does not count: it ran nothing, or not the plan's method. */
function proofGap(proof: ProofResult, plan: PlanResult | undefined): string | undefined {
	if (proof.steps.length === 0) return "it says ok but ran no steps";
	const planned = plan?.proofMethod ?? "no method";
	if (proof.method !== planned) return `it ran method ${proof.method}, but the plan says ${planned}`;
	return undefined;
}

function applyProof(draft: EpicState, step: WorkflowStep, id: string, proof: ProofResult): Effect[] {
	const gap = proof.ok ? proofGap(proof, draft.stories[id].plan) : undefined;
	if (proof.ok && !gap) {
		draft.stories[id].proof = proof;
		return passFrom(draft, id, step.id);
	}
	const why = gap ? `it does not count: ${gap}` : `failed: ${proof.behavior}`;
	return failRound(draft, id, step.id, `The runtime proof for story ${id} ${why}.`);
}

function applySplit(draft: EpicState, step: WorkflowStep, result: StoriesResult): Effect[] {
	const again = `The epic stays at ${step.id}; spawn ${step.id} again.`;
	if (result.stories.length === 0) return [notify(`The story split returned no stories. ${again}`)];
	const taken = result.stories.find((s) => isProjectStep(draft, s.id));
	if (taken) {
		return [notify(`The story split was rejected: the story id ${taken.id} is taken by a project step of the workflow (/story ${taken.id}). ${again}`)];
	}
	let waves: string[][];
	try {
		waves = computeWaves(result.stories);
	} catch (err) {
		if (!(err instanceof GraphError)) throw err;
		return [notify(`The story split was rejected: ${err.message}. ${again}`)];
	}
	const specs = new Map(result.stories.map((s) => [s.id, s]));
	const first = firstStage(draft);
	draft.stories = {};
	waves.forEach((ids, i) => {
		for (const id of ids) draft.stories[id] = newStory(specs.get(id) as StorySpec, i + 1, first);
	});
	draft.order = waves.flat();
	draft.phase = phaseAfter(draft, projectIndex(draft, step.id));
	const summary = waves.map((ids, i) => `wave ${i + 1}: ${ids.join(", ")}`).join("; ");
	return [notify(`Split into ${draft.order.length} stories (${summary}). Report them to the user and wait for approval unless auto mode is on.`)];
}

/** The issue writer's drafts: the extension creates the issues, in story order, and records them with recordIssues. */
function applyIssues(draft: EpicState, step: WorkflowStep, result: IssuesResult): Effect[] {
	const missing = draft.order.filter((id) => !Object.hasOwn(result.stories, id));
	if (missing.length > 0) {
		return [notify(`The issue writer gave no issue for stories ${missing.join(", ")}. The epic stays at ${step.id}; spawn ${step.id} again.`)];
	}
	const stories = Object.fromEntries(draft.order.map((id) => [id, result.stories[id]]));
	return [{ type: "create-issues", epic: result.epic, stories }];
}

/** The extension created the issues: stores their numbers and moves past the issues step. */
export function recordIssues(state: EpicState, config: WorkflowConfig, epic: number, stories: Record<string, number>): Step {
	const index = state.steps.project.findIndex((step) => step.kind === "issues");
	const step = state.steps.project[index];
	if (!step || state.phase !== phaseOf(step)) throw new Error(`The epic is at ${state.phase}, not its issues step${step ? ` ${step.id}` : ""}: no issues are due.`);
	const draft = structuredClone(state);
	draft.epicIssue = epic;
	for (const [id, issue] of Object.entries(stories)) {
		const s = storyOf(draft, id);
		if (s) s.issue = issue;
	}
	draft.phase = phaseAfter(draft, index);
	return { state: draft, effects: [] };
}

/** The user's OK on the plan. Allowed only while the epic awaits approval. */
export function approve(state: EpicState, config: WorkflowConfig): EpicState {
	if (state.phase !== "awaiting-approval") throw new Error(`Nothing awaits approval: the epic is at ${state.phase}.`);
	const draft = structuredClone(state);
	draft.approved = true;
	draft.phase = afterApproval(draft);
	return draft;
}

/** Sends an epic awaiting approval back to a spec or split step before approval. The stories are cleared; the split makes new ones. */
export function replan(state: EpicState, to: string): EpicState {
	if (state.phase !== "awaiting-approval") throw new Error(`Only a plan awaiting approval can be re-planned: the epic is at ${state.phase}.`);
	const index = projectIndex(state, to);
	const step = state.steps.project[index];
	if (!step || (step.kind !== "spec" && step.kind !== "split") || index > approvalIndex(state)) {
		throw new Error(`${to} is not a spec or split step before approval, so the plan cannot go back to it.`);
	}
	if (!appliesTo(step, state.size, false)) throw new Error(`A ${state.size} change has no ${to} to go back to; start a new epic instead.`);
	const draft = structuredClone(state);
	draft.phase = phaseOf(step);
	draft.approved = false;
	draft.stories = {};
	draft.order = [];
	draft.rounds = {};
	draft.extraRounds = {};
	return draft;
}

export { readyStories, recordPr, setRisky, storyCommand, waitingOnMerge } from "./epic-stories.ts";
