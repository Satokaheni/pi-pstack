import { Value } from "typebox/value";
import { computeWaves, GraphError, type StorySpec } from "./graph.ts";
import type { LessonEntry } from "./lessons.ts";
import {
	schemaForStage,
	validatePlan,
	type CodeResult,
	type CuratorResult,
	type Finding,
	type IssuesResult,
	type PlanResult,
	type ProofResult,
	type StageResult,
	type StoriesResult,
	type TestsResult,
} from "./results.ts";
import type { NormalizedReview } from "./review.ts";
import { slugify } from "./runner.ts";
import type { Loop, StageKey, WorkflowConfig } from "./workflow.ts";

export type EpicSize = "tiny" | "small" | "epic";

export type EpicPhase = "spec" | "spec-review" | "split" | "awaiting-approval" | "issues" | "running" | "curate" | "done";

export type StoryStage =
	| "impl"
	| "impl-review"
	| "tests"
	| "tests-review"
	| "code"
	| "code-review"
	| "proof"
	| "deslop"
	| "thermo"
	| "interrogate"
	| "pr"
	| "done"
	| "stuck"
	| "dropped"
	| "blocked";

/** Stages whose fail sends the story to the Code Writer and back to the stage after the fix's test run. */
export type FixStage = "proof" | "thermo" | "interrogate";

/** Round counters and active run ids, kept by the epic (spec loop) and by each story. */
interface Track {
	rounds: Partial<Record<Loop, number>>;
	extraRounds: Partial<Record<Loop, number>>;
	running: string[];
}

export interface StoryState extends Track {
	spec: StorySpec;
	wave: number;
	stage: StoryStage;
	fixFor?: FixStage;
	risky: boolean;
	plan?: PlanResult;
	proof?: ProofResult;
	testCommand?: string;
	branch?: string;
	worktree?: string;
	base?: string;
	issue?: number;
	prUrl?: string;
	draft?: boolean;
	/** The interrogate results of the current round, one per reviewer role. */
	interrogateResults: { role: string; review: NormalizedReview }[];
	stuckReason?: string;
	/** For a stuck story: the loop at its limit and the stage whose fail counted the last round. */
	stuckAt?: { loop: Loop; stage: StageKey };
	/** Set when the first role is spawned for the story. */
	started?: boolean;
	/** The Code Writer's one send-back to the Test Writer has been used. */
	testWrongUsed?: boolean;
}

export interface EpicState extends Track {
	slug: string;
	name: string;
	size: EpicSize;
	phase: EpicPhase;
	approved: boolean;
	stories: Record<string, StoryState>;
	order: string[];
	epicIssue?: number;
	createdAt: number;
}

export type Effect =
	| { type: "run-tests"; story: string }
	| { type: "open-pr"; story: string; draft: boolean }
	| { type: "lessons"; entries: LessonEntry[] }
	| { type: "notify"; text: string }
	| { type: "curator-edits"; edits: CuratorResult["edits"] };

export type SpawnCheck = { ok: true } | { ok: false; reason: string };

export interface Step {
	state: EpicState;
	effects: Effect[];
}

interface AdvanceContext {
	config: WorkflowConfig;
	story: string | undefined;
	/** The schema-checked result data, or the NormalizedReview for a passing review. */
	data: unknown;
	now: number;
}

interface LoopRule {
	loop: Loop;
	author: StageKey;
	/** Story stages the fix returns to after its test run passes. */
	fixFor?: FixStage;
}

interface StageRule {
	/** Epic-level stages run in this phase. Without it the stage is a story stage: it runs while the epic is `running`, at the story stage of the same name. */
	phase?: EpicPhase;
	/** Refused before approval unless auto mode is on. */
	gated: boolean;
	/** Recorded with `recordReview`; every other stage goes through `recordExit`. */
	review?: boolean;
	/** A fail here counts a round of `loop` and sends the work back to `author`. */
	fail?: LoopRule;
	/** Story stages: where the story goes when this stage passes. */
	next?: StoryStage;
	/** Story stages whose result is followed by a test run; `next` applies once the run passes. */
	tested?: boolean;
	/** Story stages passed over on the way forward when this returns true. */
	skip?: (state: EpicState, story: StoryState, config: WorkflowConfig) => boolean;
	/** Applies a schema-checked result (or a passing review). Story stages without one pass to `next` (or start the test run). */
	advance?: (draft: EpicState, ctx: AdvanceContext) => Effect[];
}

const tiny = (state: EpicState): boolean => state.size === "tiny";

/** The transition table: one entry per stage. */
const STAGES: Record<StageKey, StageRule> = {
	spec: {
		phase: "spec",
		gated: false,
		advance: (draft) => {
			draft.phase = "spec-review";
			return [];
		},
	},
	"spec-review": {
		phase: "spec-review",
		gated: false,
		review: true,
		fail: { loop: "spec", author: "spec" },
		advance: (draft) => {
			draft.phase = "split";
			return [];
		},
	},
	split: { phase: "split", gated: false, advance: (draft, ctx) => applySplit(draft, ctx.data as StoriesResult) },
	issues: { phase: "issues", gated: true, advance: (draft, ctx) => applyIssues(draft, ctx.data as IssuesResult) },
	curator: {
		phase: "curate",
		gated: false,
		advance: (draft, ctx) => {
			draft.phase = "done";
			return [{ type: "curator-edits", edits: (ctx.data as CuratorResult).edits }];
		},
	},
	impl: { gated: true, fail: { loop: "impl", author: "impl" }, next: "impl-review", advance: applyPlan },
	"impl-review": { gated: true, review: true, fail: { loop: "impl", author: "impl" }, next: "tests", advance: passPlanReview },
	tests: { gated: true, next: "tests-review", advance: applyTests },
	"tests-review": { gated: true, review: true, fail: { loop: "tests", author: "tests" }, next: "code" },
	code: { gated: true, fail: { loop: "code", author: "code" }, next: "code-review", tested: true, advance: applyCode },
	"code-review": { gated: true, review: true, fail: { loop: "code", author: "code" }, next: "proof" },
	proof: {
		gated: true,
		fail: { loop: "proof", author: "code", fixFor: "proof" },
		next: "deslop",
		skip: (_state, s) => !s.plan || s.plan.proofMethod === "none",
		advance: applyProof,
	},
	deslop: { gated: true, fail: { loop: "code", author: "code" }, next: "thermo", tested: true, skip: tiny },
	thermo: { gated: true, review: true, fail: { loop: "thermo", author: "code", fixFor: "thermo" }, next: "interrogate", skip: tiny },
	interrogate: {
		gated: true,
		review: true,
		fail: { loop: "interrogate", author: "code", fixFor: "interrogate" },
		next: "pr",
		skip: (state, s, config) => tiny(state) || !s.risky || !config.interrogateRisky || config.roles.interrogate.length === 0,
	},
};

/** The run id a story holds while the extension runs its tests, so no role spawns meanwhile. A restart clears it with the other run ids. */
const TEST_RUN = "tests";

/** Story stages that hold no slot of `maxParallelStories`. */
const INACTIVE = new Set<StoryStage>(["done", "stuck", "dropped", "blocked"]);

const isoDate = (now: number): string => new Date(now).toISOString().slice(0, 10);
const notify = (text: string): Effect => ({ type: "notify", text });
const isStageKey = (stage: string): stage is StageKey => Object.hasOwn(STAGES, stage);

function newStory(spec: StorySpec, wave: number, stage: StoryStage): StoryState {
	return { spec, wave, stage, rounds: {}, extraRounds: {}, risky: false, running: [], interrogateResults: [] };
}

export function startEpic(name: string, size: EpicSize, now: number): EpicState {
	const state: EpicState = {
		slug: `${isoDate(now)}-${slugify(name)}`,
		name,
		size,
		phase: size === "epic" ? "spec" : "awaiting-approval",
		approved: size === "tiny",
		rounds: {},
		extraRounds: {},
		stories: {},
		order: [],
		running: [],
		createdAt: now,
	};
	if (size !== "epic") {
		state.stories.s1 = newStory({ id: "s1", title: name, acceptance: [], dependsOn: [] }, 1, size === "tiny" ? "code" : "impl");
		state.order = ["s1"];
	}
	return state;
}

function roleName(config: WorkflowConfig, stage: StageKey): string {
	const role = config.roles[stage];
	return Array.isArray(role) ? role.join(", ") : role;
}

/** A stage as the orchestrator spawns it: "code-writer (code)". */
const who = (config: WorkflowConfig, stage: StageKey): string => `${roleName(config, stage)} (${stage})`;

const limitOf = (config: WorkflowConfig, track: Track, loop: Loop): number =>
	config.maxRounds[loop] + (track.extraRounds[loop] ?? 0);

function afterApproval(state: EpicState, config: WorkflowConfig): EpicPhase {
	return config.trackIssues && state.size === "epic" ? "issues" : "running";
}

/** The phase spawns are checked against: approval (by the user, or auto mode) opens the phase after `awaiting-approval`. */
function effectivePhase(state: EpicState, config: WorkflowConfig, auto: boolean): EpicPhase {
	if (state.phase === "awaiting-approval" && (state.approved || auto)) return afterApproval(state, config);
	return state.phase;
}

/** A small epic's approval report is the story and its plan, so its planner and plan reviewer run before approval. */
const preApproval = (state: EpicState, stage: StageKey): boolean =>
	state.size === "small" && (stage === "impl" || stage === "impl-review");

function stageForPhase(phase: EpicPhase): StageKey | undefined {
	return (Object.keys(STAGES) as StageKey[]).find((stage) => STAGES[stage].phase === phase);
}

function expectedStage(config: WorkflowConfig, phase: EpicPhase): string {
	if (phase === "running") return "a story stage";
	if (phase === "awaiting-approval") return "none until approval (/approve)";
	const stage = stageForPhase(phase);
	return stage ? who(config, stage) : "none (the epic is done)";
}

/** "the epic is at <phase>", noting when approval is taken as given. */
function epicAt(state: EpicState, phase: EpicPhase): string {
	if (phase === state.phase) return `the epic is at ${phase}`;
	return `the epic is at ${state.phase} (${state.approved ? "approved" : "auto mode treats approval as given"})`;
}

function storyOf(state: EpicState, id: string): StoryState | undefined {
	return Object.hasOwn(state.stories, id) ? state.stories[id] : undefined;
}

function trackOf(state: EpicState, story: string | undefined): Track | undefined {
	return story === undefined ? state : storyOf(state, story);
}

const activeCount = (state: EpicState): number =>
	Object.values(state.stories).filter((s) => s.started && !INACTIVE.has(s.stage)).length;

/** Why a story at pr, done, stuck, dropped or blocked runs no role. */
function restingReason(s: StoryState, id: string): string | undefined {
	switch (s.stage) {
		case "pr":
			return `Story ${id} passed every stage: the extension opens its PR, and no role runs.`;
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

/** Checks for a story stage once the stage itself matches. */
function storySpawnProblem(state: EpicState, config: WorkflowConfig, stage: StageKey, id: string, s: StoryState): string | undefined {
	if (s.running.includes(TEST_RUN)) return `Story ${id} is waiting for its test run to finish.`;
	const slots = stage === "interrogate" ? config.roles.interrogate.length - s.interrogateResults.length : 1;
	if (s.running.length >= slots) return `Story ${id} already has ${stage} running (${s.running.join(", ")}).`;

	const loops = [STAGES[stage].fail?.loop, stage === "code" && s.fixFor ? STAGES[s.fixFor].fail?.loop : undefined];
	for (const loop of loops) {
		if (loop && (s.rounds[loop] ?? 0) >= limitOf(config, s, loop)) {
			return `Story ${id}'s ${loop} loop is at its limit (${s.rounds[loop]} of ${limitOf(config, s, loop)} rounds). Report it to the user, who can run /story ${id} retry [n], /story ${id} pass or /story ${id} drop.`;
		}
	}

	if (!s.started) {
		const waiting = s.spec.dependsOn.filter((dep) => storyOf(state, dep)?.stage !== "done");
		if (waiting.length > 0) return `Story ${id} waits for ${waiting.join(", ")} to be done.`;
		if (activeCount(state) >= config.maxParallelStories) {
			return `Story ${id} waits: ${config.maxParallelStories} stories are already running (maxParallelStories).`;
		}
	}

	if (stage === "proof") {
		const ports = new Set(s.plan?.ports ?? []);
		for (const other of state.order) {
			const o = state.stories[other];
			const shared = other === id || o.stage !== "proof" || o.running.length === 0 ? [] : (o.plan?.ports ?? []).filter((p) => ports.has(p));
			if (shared.length > 0) return `Story ${id}'s proof needs port ${shared.join(", ")}, which story ${other}'s proof is using. Wait for it to finish.`;
		}
	}
	return undefined;
}

export function checkSpawn(
	state: EpicState,
	config: WorkflowConfig,
	stage: StageKey,
	story: string | undefined,
	auto: boolean,
): SpawnCheck {
	const refuse = (reason: string): SpawnCheck => ({ ok: false, reason });
	const rule = STAGES[stage];
	const role = who(config, stage);
	const phase = effectivePhase(state, config, auto);
	const early = state.phase === "awaiting-approval" && preApproval(state, stage);
	if (rule.gated && phase === "awaiting-approval" && !early) {
		return refuse(`${role} waits for approval: the epic is awaiting approval. Ask the user to run /approve, or turn on auto mode (/auto on).`);
	}

	if (rule.phase) {
		if (story !== undefined) return refuse(`${role} is an epic stage and takes no story.`);
		const current = stageForPhase(phase);
		const loop = current && STAGES[current].fail?.loop;
		if (loop && (state.rounds[loop] ?? 0) >= limitOf(config, state, loop)) {
			return refuse(`The ${loop} loop is stuck after ${state.rounds[loop]} failing rounds. Report the disagreement to the user, who can run /story ${loop} retry [n] or /story ${loop} pass.`);
		}
		if (rule.phase !== phase) return refuse(`${role} is out of order: ${epicAt(state, phase)}, so the next stage is ${expectedStage(config, phase)}.`);
		if (state.running.length > 0) return refuse(`${role} is already running (${state.running.join(", ")}).`);
		return { ok: true };
	}

	if (phase !== "running" && !early) {
		return refuse(`${role} is a story stage, but ${epicAt(state, phase)}, so the next stage is ${expectedStage(config, phase)}.`);
	}
	if (story === undefined) return refuse(`${role} needs a story id.`);
	const s = storyOf(state, story);
	if (!s) return refuse(`Unknown story ${story}. Stories: ${state.order.join(", ")}.`);
	const resting = restingReason(s, story);
	if (resting) return refuse(resting);
	if (s.stage !== stage) {
		return refuse(`${role} is out of order: story ${story} is at ${s.stage}, so spawn ${who(config, s.stage as StageKey)} next.`);
	}
	const problem = storySpawnProblem(state, config, stage, story, s);
	return problem ? refuse(problem) : { ok: true };
}

/** Records a run that `checkSpawn` allowed. A spawn past `awaiting-approval` (auto mode, or a pre-approved tiny epic) moves the phase on. */
export function recordSpawn(state: EpicState, stage: StageKey, story: string | undefined, runId: string): EpicState {
	const draft = structuredClone(state);
	if (draft.phase === "awaiting-approval" && !preApproval(draft, stage)) draft.phase = STAGES[stage].phase ?? "running";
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

/** Why a result for this stage cannot be applied now, if it cannot. */
function staleReason(state: EpicState, stage: StageKey, story: string | undefined): string | undefined {
	const rule = STAGES[stage];
	if (rule.phase) return rule.phase === state.phase ? undefined : `the epic is at ${state.phase}`;
	const at = story === undefined ? undefined : storyOf(state, story)?.stage;
	const open = state.phase === "running" || (state.phase === "awaiting-approval" && preApproval(state, stage));
	return open && at === stage ? undefined : `story ${story} is at ${at ?? "nothing"} and the epic at ${state.phase}`;
}

/** Puts the epic (for an epic stage) or the story (for a story stage) at `stage`. */
function moveTo(draft: EpicState, story: string | undefined, stage: StageKey): void {
	const phase = STAGES[stage].phase;
	if (phase) draft.phase = phase;
	else draft.stories[story as string].stage = stage as StoryStage;
}

function label(stage: StageKey, story: string | undefined): string {
	return story === undefined ? stage : `${stage} (story ${story})`;
}

/** Moves the story forward to `stage`, passing over stages whose `skip` holds. Reaching `pr` opens the PR. */
function enter(draft: EpicState, config: WorkflowConfig, id: string, stage: StoryStage): Effect[] {
	const s = draft.stories[id];
	let at = stage;
	while (isStageKey(at) && STAGES[at].skip?.(draft, s, config)) at = STAGES[at].next as StoryStage;
	s.stage = at;
	if (at === "interrogate") s.interrogateResults = [];
	return at === "pr" ? [{ type: "open-pr", story: id, draft: false }] : [];
}

/** The story passed `stage`. After a fix, passing code (its test run) returns to the stage that asked for the fix. */
function passFrom(draft: EpicState, config: WorkflowConfig, id: string, stage: StageKey): Effect[] {
	const s = draft.stories[id];
	const back = stage === "code" ? s.fixFor : undefined;
	if (back) {
		delete s.fixFor;
		return enter(draft, config, id, back);
	}
	return enter(draft, config, id, STAGES[stage].next as StoryStage);
}

function startTests(draft: EpicState, id: string): Effect[] {
	draft.stories[id].running.push(TEST_RUN);
	return [{ type: "run-tests", story: id }];
}

/**
 * A failed round at `at`: counts a round of its loop, then sends the work back to the loop's author.
 * At the limit a story becomes stuck (draft PR plus a notify); the epic stays at the review stage.
 */
function failRound(draft: EpicState, config: WorkflowConfig, story: string | undefined, at: StageKey, headline: string, entries: LessonEntry[] = []): Effect[] {
	const { loop, author, fixFor } = STAGES[at].fail as LoopRule;
	const effects: Effect[] = entries.length > 0 ? [{ type: "lessons", entries }] : [];
	const track = trackOf(draft, story) as Track;
	const round = (track.rounds[loop] ?? 0) + 1;
	track.rounds[loop] = round;
	const limit = limitOf(config, track, loop);
	if (round < limit) {
		moveTo(draft, story, author);
		if (story !== undefined && fixFor) draft.stories[story].fixFor = fixFor;
		effects.push(notify(`${headline} Round ${round} of ${limit}; spawn ${who(config, author)} with these findings.`));
		return effects;
	}
	if (story === undefined) {
		effects.push(
			notify(
				`The ${loop} loop is stuck: ${headline} That was round ${round} of ${limit}; it stays at ${at}. Report the disagreement to the user, who can run /story ${loop} retry [n] or /story ${loop} pass.`,
			),
		);
		return effects;
	}
	const s = draft.stories[story];
	s.stage = "stuck";
	s.stuckAt = { loop, stage: at };
	s.stuckReason = `the ${loop} loop used ${round} of ${limit} rounds. ${headline}`;
	effects.push(
		{ type: "open-pr", story, draft: true },
		notify(
			`Story ${story} is stuck: ${s.stuckReason} A draft PR opens with the work so far. Report it to the user, who can run /story ${story} retry [n], /story ${story} pass or /story ${story} drop. Other stories go on.`,
		),
	);
	return effects;
}

/** Records the exit of a non-review run. A review run that ended without a result also comes here. */
export function recordExit(
	state: EpicState,
	config: WorkflowConfig,
	stage: StageKey,
	story: string | undefined,
	runId: string,
	result: StageResult | undefined,
	now: number,
): Step {
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	const data: unknown = structuredClone(result?.data);
	const rule = STAGES[stage];
	const draft = finishRun(state, story, runId);
	const what = label(stage, story);
	if (!result) {
		const text = `${what} ended with no result. It stays at ${stage} and no round was used; spawn ${roleName(config, stage)} again.`;
		return { state: draft, effects: [notify(text)] };
	}
	if (rule.review) throw new Error(`${stage} is a review stage: record it with recordReview`);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [notify(`Ignored the ${what} result: ${stale}.`)] };
	if (result.stage !== stage) {
		return { state: draft, effects: [notify(`Ignored the ${what} result: it was submitted for stage ${result.stage}.`)] };
	}
	if (!Value.Check(schemaForStage(stage), data)) {
		const first = Value.Errors(schemaForStage(stage), data)[0];
		const text = `Ignored the ${what} result: it does not match the ${stage} schema at ${first?.instancePath || "/"} (${first?.message}). No round was used; spawn it again.`;
		return { state: draft, effects: [notify(text)] };
	}
	if (rule.advance) return { state: draft, effects: rule.advance(draft, { config, story, data, now }) };
	const id = story as string;
	return { state: draft, effects: rule.tested ? startTests(draft, id) : passFrom(draft, config, id, stage) };
}

function evidence(f: Finding): string {
	if (f.command) return f.excerpt ? `\`${f.command}\` output: ${f.excerpt}` : `\`${f.command}\``;
	return `${f.location ?? "?"}: ${f.change ?? "?"}`;
}

function lessonsFor(draft: EpicState, config: WorkflowConfig, story: string | undefined, stage: StageKey, reviewer: string, blockers: Finding[], now: number): LessonEntry[] {
	const author = roleName(config, (STAGES[stage].fail as LoopRule).author);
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

/**
 * Records a review after normalization. A fail sends the work back to its author, counts a round and emits lessons.
 * `role` names the reviewer; interrogate needs it, since its roles run in parallel and the stage decides once each has reported.
 */
export function recordReview(
	state: EpicState,
	config: WorkflowConfig,
	stage: StageKey,
	story: string | undefined,
	runId: string,
	normalized: NormalizedReview,
	now: number,
	role?: string,
): Step {
	const rule = STAGES[stage];
	if (!rule.review) throw new Error(`${stage} is not a review stage: record it with recordExit`);
	const ignored = unknownRun(state, story, runId);
	if (ignored) return ignored;
	const review = structuredClone(normalized);
	const draft = finishRun(state, story, runId);
	const what = label(stage, story);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [notify(`Ignored the ${what} review: ${stale}.`)] };

	const effects: Effect[] = [];
	if (review.downgraded.length > 0) {
		effects.push(notify(`${what}: recorded as notes, not blockers, because they were not proven: ${review.downgraded.join("; ")}.`));
	}
	if (stage === "interrogate") {
		effects.push(...recordInterrogation(draft, config, story as string, review, role, now));
		return { state: draft, effects };
	}
	if (review.verdict === "pass") {
		effects.push(...(rule.advance ? rule.advance(draft, { config, story, data: review, now }) : passFrom(draft, config, story as string, stage)));
		return { state: draft, effects };
	}
	const entries = lessonsFor(draft, config, story, stage, roleName(config, stage), review.blockers, now);
	effects.push(...failRound(draft, config, story, stage, `${what} failed. Blockers: ${titles(review.blockers)}.`, entries));
	return { state: draft, effects };
}

/** Keeps one interrogate result per role and decides once every role has reported: any fail fails the stage. */
function recordInterrogation(draft: EpicState, config: WorkflowConfig, id: string, review: NormalizedReview, role: string | undefined, now: number): Effect[] {
	const roles = config.roles.interrogate;
	if (role === undefined || !roles.includes(role)) {
		throw new Error(`An interrogate review needs its reviewer role, one of ${roles.join(", ")} (got ${role ?? "none"})`);
	}
	const s = draft.stories[id];
	s.interrogateResults = [...s.interrogateResults.filter((r) => r.role !== role), { role, review }];
	const missing = roles.filter((r) => !s.interrogateResults.some((x) => x.role === r));
	if (missing.length > 0) return [notify(`interrogate (story ${id}): ${role} gave ${review.verdict}. Waiting for ${missing.join(", ")}.`)];

	const fails = s.interrogateResults.filter((r) => r.review.verdict === "fail");
	if (fails.length === 0) return passFrom(draft, config, id, "interrogate");
	const entries = fails.flatMap((r) => lessonsFor(draft, config, id, "interrogate", r.role, r.review.blockers, now));
	const blockers = fails.map((r) => `${r.role}: ${titles(r.review.blockers)}`).join("; ");
	return failRound(draft, config, id, "interrogate", `interrogate (story ${id}) failed. Blockers: ${blockers}.`, entries);
}

/** The command the extension runs for a story: the configured one, unless it is "detect", then the Test Writer's. */
export function storyTestCommand(story: StoryState, config: WorkflowConfig): string | undefined {
	return config.testCommand !== "detect" ? config.testCommand : story.testCommand;
}

/** Records the extension's test run for a story at code or deslop. A fail counts a Code Writer round. */
export function recordTests(state: EpicState, config: WorkflowConfig, id: string, passed: boolean, output: string): Step {
	const draft = structuredClone(state);
	const s = storyOf(draft, id);
	if (!s?.running.includes(TEST_RUN)) {
		return { state: draft, effects: [notify(`Ignored a test result for story ${id}: no test run was pending.`)] };
	}
	s.running = s.running.filter((r) => r !== TEST_RUN);
	const at = s.stage;
	if (!isStageKey(at) || !STAGES[at].tested) {
		return { state: draft, effects: [notify(`Ignored a test result for story ${id}: it is at ${at} now.`)] };
	}
	if (passed) return { state: draft, effects: passFrom(draft, config, id, at) };
	if (!storyTestCommand(s, config)) {
		const text = `Story ${id} has no test command, so its tests could not run. It stays at ${at} and no round was used. Set testCommand in workflow.json, or have the Test Writer name one.`;
		return { state: draft, effects: [notify(text)] };
	}
	const tail = output.trim().slice(-600);
	return { state: draft, effects: failRound(draft, config, id, at, `The tests failed after ${at} (story ${id}). Output: ${tail}`) };
}

function applyPlan(draft: EpicState, ctx: AdvanceContext): Effect[] {
	const id = ctx.story as string;
	const plan = ctx.data as PlanResult;
	draft.stories[id].plan = plan;
	const problems = validatePlan(plan, ctx.config);
	if (problems.length === 0) return passFrom(draft, ctx.config, id, "impl");
	return failRound(draft, ctx.config, id, "impl", `The plan for story ${id} is invalid: ${problems.join("; ")}.`);
}

function passPlanReview(draft: EpicState, ctx: AdvanceContext): Effect[] {
	const id = ctx.story as string;
	const effects = passFrom(draft, ctx.config, id, "impl-review");
	if (draft.phase === "awaiting-approval") {
		effects.push(notify(`The plan for story ${id} passed review. Report the story and its plan summary to the user and wait for approval unless auto mode is on.`));
	}
	return effects;
}

function applyTests(draft: EpicState, ctx: AdvanceContext): Effect[] {
	const id = ctx.story as string;
	draft.stories[id].testCommand = (ctx.data as TestsResult).command;
	return passFrom(draft, ctx.config, id, "tests");
}

/** The Code Writer may send the story back to the tests once, when it reports a wrong test. */
function applyCode(draft: EpicState, ctx: AdvanceContext): Effect[] {
	const id = ctx.story as string;
	const s = draft.stories[id];
	const testWrong = (ctx.data as CodeResult).testWrong?.trim();
	if (!testWrong) return startTests(draft, id);
	if (s.testWrongUsed) {
		return [
			notify(
				`Story ${id}: the Code Writer says a test is wrong (${testWrong}), but its one send-back to the Test Writer is used. It stays at code; spawn ${who(ctx.config, "code")} to make the tests pass, or report the disagreement to the user.`,
			),
		];
	}
	s.testWrongUsed = true;
	return failRound(draft, ctx.config, id, "tests-review", `Story ${id} goes back to the tests: the Code Writer says a test is wrong: ${testWrong}.`);
}

function applyProof(draft: EpicState, ctx: AdvanceContext): Effect[] {
	const id = ctx.story as string;
	const proof = ctx.data as ProofResult;
	if (proof.ok) {
		draft.stories[id].proof = proof;
		return passFrom(draft, ctx.config, id, "proof");
	}
	return failRound(draft, ctx.config, id, "proof", `The runtime proof for story ${id} failed: ${proof.behavior}.`);
}

function applySplit(draft: EpicState, result: StoriesResult): Effect[] {
	if (result.stories.length === 0) {
		return [notify("The story split returned no stories. The epic stays at split; spawn split again.")];
	}
	if (result.stories.some((s) => s.id === "spec")) {
		return [notify("The story split was rejected: the story id spec is reserved for the spec loop (/story spec). The epic stays at split; spawn split again.")];
	}
	let waves: string[][];
	try {
		waves = computeWaves(result.stories);
	} catch (err) {
		if (!(err instanceof GraphError)) throw err;
		return [notify(`The story split was rejected: ${err.message}. The epic stays at split; spawn split again.`)];
	}
	const specs = new Map(result.stories.map((s) => [s.id, s]));
	draft.stories = {};
	waves.forEach((ids, i) => {
		for (const id of ids) draft.stories[id] = newStory(specs.get(id) as StorySpec, i + 1, "impl");
	});
	draft.order = waves.flat();
	draft.phase = "awaiting-approval";
	const summary = waves.map((ids, i) => `wave ${i + 1}: ${ids.join(", ")}`).join("; ");
	return [notify(`Split into ${draft.order.length} stories (${summary}). Report them to the user and wait for approval unless auto mode is on.`)];
}

function applyIssues(draft: EpicState, result: IssuesResult): Effect[] {
	const missing = draft.order.filter((id) => !Object.hasOwn(result.stories, id));
	if (missing.length > 0) {
		return [notify(`The issue writer gave no issue for stories ${missing.join(", ")}. The epic stays at issues; spawn issues again.`)];
	}
	draft.epicIssue = result.epic;
	for (const id of draft.order) draft.stories[id].issue = result.stories[id];
	draft.phase = "running";
	return [];
}

/** The user's OK on the split. Allowed only while the epic awaits approval. */
export function approve(state: EpicState, config: WorkflowConfig): EpicState {
	if (state.phase !== "awaiting-approval") throw new Error(`Nothing awaits approval: the epic is at ${state.phase}.`);
	const draft = structuredClone(state);
	draft.approved = true;
	draft.phase = afterApproval(draft, config);
	return draft;
}

/** Sends an epic awaiting approval back to the spec or the split. The stories are cleared; the split makes new ones. */
export function replan(state: EpicState, to: "spec" | "split"): EpicState {
	if (state.phase !== "awaiting-approval") throw new Error(`Only a plan awaiting approval can be re-planned: the epic is at ${state.phase}.`);
	if (state.size !== "epic") throw new Error(`A ${state.size} change has no spec or split to go back to; start a new epic instead.`);
	const draft = structuredClone(state);
	draft.phase = to;
	draft.approved = false;
	draft.stories = {};
	draft.order = [];
	return draft;
}

/** Every story is done, dropped or blocked: the epic moves to the curator, or ends. */
function finishIfComplete(draft: EpicState, config: WorkflowConfig): void {
	const settled = (id: string) => ["done", "dropped", "blocked"].includes(draft.stories[id].stage);
	if (draft.phase === "running" && draft.order.every(settled)) draft.phase = config.curator ? "curate" : "done";
}

/** Unmerged PRs of a story with several dependencies (each dependency's PR URL, or "story <id>" when it has none). */
function unmergedDeps(state: EpicState, s: StoryState, mergedPrs: ReadonlySet<string>): string[] {
	if (s.spec.dependsOn.length < 2) return [];
	return s.spec.dependsOn.flatMap((dep) => {
		const url = storyOf(state, dep)?.prUrl;
		if (!url) return [`story ${dep}`];
		return mergedPrs.has(url) ? [] : [url];
	});
}

/**
 * Stories whose next role can be spawned now: started stories with a free slot at a role stage, and new stories
 * whose dependencies allow it (one dependency done, or several merged) within `maxParallelStories`.
 * `busy` holds ports in use outside this check; a story at proof waits while any of its ports is busy.
 */
export function readyStories(state: EpicState, config: WorkflowConfig, mergedPrs: ReadonlySet<string>, busy: ReadonlySet<number>): string[] {
	const ready: string[] = [];
	let free = config.maxParallelStories - activeCount(state);
	for (const id of state.order) {
		const s = state.stories[id];
		if (!isStageKey(s.stage) || !checkSpawn(state, config, s.stage, id, false).ok) continue;
		if (s.stage === "proof" && (s.plan?.ports ?? []).some((p) => busy.has(p))) continue;
		if (!s.started) {
			if (free <= 0 || unmergedDeps(state, s, mergedPrs).length > 0) continue;
			free--;
		}
		ready.push(id);
	}
	return ready;
}

/** New stories with several dependencies, all done, that wait for some of their PRs to merge: story id → unmerged PRs. */
export function waitingOnMerge(state: EpicState, mergedPrs: ReadonlySet<string>): Record<string, string[]> {
	const waiting: Record<string, string[]> = {};
	for (const id of state.order) {
		const s = state.stories[id];
		if (s.started || INACTIVE.has(s.stage)) continue;
		if (!s.spec.dependsOn.every((dep) => storyOf(state, dep)?.stage === "done")) continue;
		const unmerged = unmergedDeps(state, s, mergedPrs);
		if (unmerged.length > 0) waiting[id] = unmerged;
	}
	return waiting;
}

/** Marks every story that depends, directly or not, on a dropped or blocked story as blocked. Returns the ids it marked. */
function blockDependents(draft: EpicState): string[] {
	const marked: string[] = [];
	let changed = true;
	while (changed) {
		changed = false;
		for (const id of draft.order) {
			const s = draft.stories[id];
			if (["done", "dropped", "blocked"].includes(s.stage)) continue;
			if (s.spec.dependsOn.some((dep) => ["dropped", "blocked"].includes(storyOf(draft, dep)?.stage ?? ""))) {
				s.stage = "blocked";
				marked.push(id);
				changed = true;
			}
		}
	}
	return marked;
}

function specCommand(state: EpicState, config: WorkflowConfig, action: "pass" | "retry" | "drop", n: number): Step {
	if (action === "drop") throw new Error("The spec loop cannot be dropped. Use /story spec retry [n] or /story spec pass.");
	const rounds = state.rounds.spec ?? 0;
	const limit = limitOf(config, state, "spec");
	if (!["spec", "spec-review"].includes(state.phase) || rounds < limit) {
		throw new Error(`The spec loop is not stuck (the epic is at ${state.phase}, ${rounds} of ${limit} rounds used).`);
	}
	const draft = structuredClone(state);
	if (action === "pass") {
		draft.phase = "split";
		return { state: draft, effects: [notify(`The user accepted the spec. Spawn ${who(config, "split")}.`)] };
	}
	draft.extraRounds.spec = (draft.extraRounds.spec ?? 0) + n;
	draft.phase = "spec";
	return { state: draft, effects: [notify(`The spec loop has ${n} more round(s). Spawn ${who(config, "spec")} with the open findings.`)] };
}

/**
 * The user's `/story <id> pass|retry [n]|drop`. `pass` and `retry` resolve a stuck story (or, with id `spec`, a stuck spec loop):
 * `pass` moves on as if the stage that got stuck had passed, `retry` grants `n` more rounds and returns to the loop's author.
 * `drop` drops a story that is not done and blocks the stories that depend on it.
 */
export function storyCommand(state: EpicState, config: WorkflowConfig, id: string, action: "pass" | "retry" | "drop", n = 1): Step {
	if (!Number.isInteger(n) || n < 1) throw new Error(`The number of rounds must be a whole number of at least 1 (got ${n}).`);
	if (id === "spec") return specCommand(state, config, action, n);
	if (!storyOf(state, id)) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	const draft = structuredClone(state);
	const s = draft.stories[id];

	if (action === "drop") {
		if (s.stage === "done" || s.stage === "dropped") throw new Error(`Story ${id} is ${s.stage} and cannot be dropped.`);
		s.stage = "dropped";
		delete s.stuckAt;
		const blocked = blockDependents(draft);
		finishIfComplete(draft, config);
		const also = blocked.length > 0 ? ` Blocked until dropped or re-planned: ${blocked.join(", ")}.` : "";
		return { state: draft, effects: [notify(`Story ${id} was dropped.${also}`)] };
	}

	if (s.stage !== "stuck" || !s.stuckAt) {
		throw new Error(`Story ${id} is not stuck (it is at ${s.stage}). /story ${id} pass and retry resolve a stuck story.`);
	}
	const { loop, stage } = s.stuckAt;
	const rule = STAGES[stage].fail as LoopRule;
	delete s.stuckAt;
	delete s.stuckReason;
	if (action === "retry") {
		s.extraRounds[loop] = (s.extraRounds[loop] ?? 0) + n;
		s.stage = rule.author as StoryStage;
		if (rule.fixFor) s.fixFor = rule.fixFor;
		const text = `Story ${id} has ${n} more ${loop} round(s), ${limitOf(config, s, loop)} in all. Spawn ${who(config, rule.author)}.`;
		return { state: draft, effects: [notify(text)] };
	}
	if (rule.fixFor === stage) delete s.fixFor;
	s.stage = stage as StoryStage;
	const effects = passFrom(draft, config, id, stage);
	return { state: draft, effects: [...effects, notify(`The user passed story ${id} at ${stage}; it is now at ${s.stage}.`)] };
}

/** Flags a story for the interrogate stage (or clears the flag). */
export function setRisky(state: EpicState, id: string, risky: boolean): EpicState {
	if (!storyOf(state, id)) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	const draft = structuredClone(state);
	draft.stories[id].risky = risky;
	return draft;
}

/** Records an opened PR. A ready PR finishes a story at pr; a draft PR belongs to a stuck story, which stays stuck. */
export function recordPr(state: EpicState, config: WorkflowConfig, id: string, url: string, draft: boolean): EpicState {
	const s = storyOf(state, id);
	if (!s) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	if (!draft && s.stage !== "pr") throw new Error(`Story ${id} is at ${s.stage}, not pr: no PR is due.`);
	const next = structuredClone(state);
	const story = next.stories[id];
	story.prUrl = url;
	story.draft = draft;
	if (!draft) {
		story.stage = "done";
		finishIfComplete(next, config);
	}
	return next;
}
