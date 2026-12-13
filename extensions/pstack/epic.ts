import { Value } from "typebox/value";
import { computeWaves, GraphError, type StorySpec } from "./graph.ts";
import type { LessonEntry } from "./lessons.ts";
import {
	schemaForStage,
	type CuratorResult,
	type Finding,
	type IssuesResult,
	type PlanResult,
	type ReviewResult,
	type StageResult,
	type StoriesResult,
} from "./results.ts";
import type { NormalizedReview } from "./review.ts";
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
	fixFor?: "proof" | "thermo" | "interrogate";
	risky: boolean;
	plan?: PlanResult;
	testCommand?: string;
	branch?: string;
	worktree?: string;
	base?: string;
	issue?: number;
	prUrl?: string;
	draft?: boolean;
	interrogateResults: ReviewResult[];
	stuckReason?: string;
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

interface StageRule {
	/** Epic-level stages run in this phase. Without it the stage is a story stage: it runs while the epic is `running`, at the story stage of the same name. */
	phase?: EpicPhase;
	/** Refused before approval unless auto mode is on. */
	gated: boolean;
	/** Review stages: the loop whose rounds a fail counts, and the author stage the fail goes back to. */
	review?: { loop: Loop; author: StageKey };
	/** Moves the (cloned) state forward after a valid result, or after a passing review. Returns effects. */
	advance?: (draft: EpicState, ctx: AdvanceContext) => Effect[];
}

/** The transition table: one entry per stage. Story stages gain their `advance` with the story pipeline. */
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
		review: { loop: "spec", author: "spec" },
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
	impl: { gated: true },
	"impl-review": { gated: true, review: { loop: "impl", author: "impl" } },
	tests: { gated: true },
	"tests-review": { gated: true, review: { loop: "tests", author: "tests" } },
	code: { gated: true },
	"code-review": { gated: true, review: { loop: "code", author: "code" } },
	proof: { gated: true },
	deslop: { gated: true },
	thermo: { gated: true, review: { loop: "thermo", author: "code" } },
	interrogate: { gated: true, review: { loop: "interrogate", author: "code" } },
};

function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "task"
	);
}

const isoDate = (now: number): string => new Date(now).toISOString().slice(0, 10);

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

function stageForPhase(phase: EpicPhase): StageKey | undefined {
	return (Object.keys(STAGES) as StageKey[]).find((stage) => STAGES[stage].phase === phase);
}

function expectedStage(phase: EpicPhase): string {
	if (phase === "running") return "a story stage";
	if (phase === "awaiting-approval") return "none until approval (/approve)";
	return stageForPhase(phase) ?? "none (the epic is done)";
}

function trackOf(state: EpicState, story: string | undefined): Track {
	if (story === undefined) return state;
	const s = state.stories[story];
	if (!s) throw new Error(`Unknown story ${story}`);
	return s;
}

export function checkSpawn(
	state: EpicState,
	config: WorkflowConfig,
	stage: StageKey,
	story: string | undefined,
	auto: boolean,
): SpawnCheck {
	const rule = STAGES[stage];
	const phase = effectivePhase(state, config, auto);
	if (rule.gated && phase === "awaiting-approval") {
		return { ok: false, reason: `${stage} waits for approval: the epic is awaiting approval. Ask the user to run /approve, or turn on auto mode.` };
	}

	if (rule.phase) {
		if (story !== undefined) return { ok: false, reason: `${stage} is an epic stage and takes no story.` };
		const current = stageForPhase(phase);
		const loop = current && STAGES[current].review?.loop;
		if (loop && (state.rounds[loop] ?? 0) >= limitOf(config, state, loop)) {
			return { ok: false, reason: `The ${loop} loop is stuck after ${state.rounds[loop]} failing rounds. Report the disagreement to the user.` };
		}
		if (rule.phase !== phase) {
			return { ok: false, reason: `${stage} is out of order: the epic is at ${phase}, so the expected stage is ${expectedStage(phase)}.` };
		}
		if (state.running.length > 0) return { ok: false, reason: `${stage} is already running (${state.running.join(", ")}).` };
		return { ok: true };
	}

	if (phase !== "running") {
		return { ok: false, reason: `${stage} is a story stage: the epic is at ${phase}, so the expected stage is ${expectedStage(phase)}.` };
	}
	if (story === undefined) return { ok: false, reason: `${stage} needs a story id.` };
	const s = state.stories[story];
	if (!s) return { ok: false, reason: `Unknown story ${story}. Stories: ${state.order.join(", ")}.` };
	if (s.stage !== stage) return { ok: false, reason: `${stage} is out of order: story ${story} is at ${s.stage}, so the expected stage is ${s.stage}.` };
	if (s.running.length > 0) return { ok: false, reason: `Story ${story} already has a run in progress (${s.running.join(", ")}).` };
	return { ok: true };
}

/** Records a run that `checkSpawn` allowed. A spawn past `awaiting-approval` (auto mode, or a pre-approved tiny epic) moves the phase on. */
export function recordSpawn(state: EpicState, stage: StageKey, story: string | undefined, runId: string): EpicState {
	const draft = structuredClone(state);
	if (draft.phase === "awaiting-approval") draft.phase = STAGES[stage].phase ?? "running";
	trackOf(draft, story).running.push(runId);
	return draft;
}

function finishRun(state: EpicState, story: string | undefined, runId: string): EpicState {
	const draft = structuredClone(state);
	const track = trackOf(draft, story);
	track.running = track.running.filter((id) => id !== runId);
	return draft;
}

/** Why a result for this stage cannot be applied now, if it cannot. */
function staleReason(state: EpicState, stage: StageKey, story: string | undefined): string | undefined {
	const rule = STAGES[stage];
	if (rule.phase) return rule.phase === state.phase ? undefined : `the epic is at ${state.phase}`;
	const at = story === undefined ? undefined : state.stories[story]?.stage;
	return state.phase === "running" && at === stage ? undefined : `story ${story} is at ${at ?? "nothing"} and the epic at ${state.phase}`;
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

function advanceWith(rule: StageRule, stage: StageKey): NonNullable<StageRule["advance"]> {
	if (!rule.advance) throw new Error(`No transition is defined for stage ${stage}`);
	return rule.advance;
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
	const rule = STAGES[stage];
	const draft = finishRun(state, story, runId);
	const what = label(stage, story);
	if (!result) {
		const text = `${what} ended with no result. It stays at ${stage} and no round was used; spawn ${roleName(config, stage)} again.`;
		return { state: draft, effects: [{ type: "notify", text }] };
	}
	if (rule.review) throw new Error(`${stage} is a review stage: record it with recordReview`);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [{ type: "notify", text: `Ignored the ${what} result: ${stale}.` }] };
	if (result.stage !== stage) {
		return { state: draft, effects: [{ type: "notify", text: `Ignored the ${what} result: it was submitted for stage ${result.stage}.` }] };
	}
	if (!Value.Check(schemaForStage(stage), result.data)) {
		const first = Value.Errors(schemaForStage(stage), result.data)[0];
		const text = `Ignored the ${what} result: it does not match the ${stage} schema at ${first?.instancePath || "/"} (${first?.message}). No round was used; spawn it again.`;
		return { state: draft, effects: [{ type: "notify", text }] };
	}
	const effects = advanceWith(rule, stage)(draft, { config, story, data: result.data, now });
	return { state: draft, effects };
}

function evidence(f: Finding): string {
	if (f.command) return f.excerpt ? `\`${f.command}\` output: ${f.excerpt}` : `\`${f.command}\``;
	return `${f.location ?? "?"}: ${f.change ?? "?"}`;
}

/** Records a review after normalization. A fail sends the work back to its author, counts a round and emits lessons. */
export function recordReview(
	state: EpicState,
	config: WorkflowConfig,
	stage: StageKey,
	story: string | undefined,
	runId: string,
	normalized: NormalizedReview,
	now: number,
): Step {
	const rule = STAGES[stage];
	if (!rule.review) throw new Error(`${stage} is not a review stage: record it with recordExit`);
	const { loop, author } = rule.review;
	const draft = finishRun(state, story, runId);
	const what = label(stage, story);
	const stale = staleReason(draft, stage, story);
	if (stale) return { state: draft, effects: [{ type: "notify", text: `Ignored the ${what} review: ${stale}.` }] };
	const advance = advanceWith(rule, stage);

	const effects: Effect[] = [];
	if (normalized.downgraded.length > 0) {
		effects.push({
			type: "notify",
			text: `${what}: recorded as notes, not blockers, because they were not proven: ${normalized.downgraded.join("; ")}.`,
		});
	}
	if (normalized.verdict === "pass") {
		effects.push(...advance(draft, { config, story, data: normalized, now }));
		return { state: draft, effects };
	}

	const entries: LessonEntry[] = normalized.blockers.map((b) => ({
		date: isoDate(now),
		epic: draft.name,
		...(story === undefined ? {} : { story }),
		author: roleName(config, author),
		reviewer: roleName(config, stage),
		title: b.title,
		evidence: evidence(b),
	}));
	effects.push({ type: "lessons", entries });

	const track = trackOf(draft, story);
	const round = (track.rounds[loop] ?? 0) + 1;
	track.rounds[loop] = round;
	const limit = limitOf(config, track, loop);
	const blockers = normalized.blockers.map((b) => b.title).join("; ");
	if (round >= limit) {
		effects.push({
			type: "notify",
			text: `The ${loop} loop is stuck: ${what} failed ${round} of ${limit} rounds. It stays at ${stage}. Open blockers: ${blockers}. Report the disagreement to the user.`,
		});
		return { state: draft, effects };
	}
	moveTo(draft, story, author);
	effects.push({
		type: "notify",
		text: `${what} failed (round ${round} of ${limit}). Blockers: ${blockers}. Spawn ${roleName(config, author)} with these findings.`,
	});
	return { state: draft, effects };
}

function applySplit(draft: EpicState, result: StoriesResult): Effect[] {
	if (result.stories.length === 0) {
		return [{ type: "notify", text: "The story split returned no stories. The epic stays at split; spawn split again." }];
	}
	let waves: string[][];
	try {
		waves = computeWaves(result.stories);
	} catch (err) {
		if (!(err instanceof GraphError)) throw err;
		return [{ type: "notify", text: `The story split was rejected: ${err.message}. The epic stays at split; spawn split again.` }];
	}
	const specs = new Map(result.stories.map((s) => [s.id, s]));
	draft.stories = {};
	waves.forEach((ids, i) => {
		for (const id of ids) draft.stories[id] = newStory(specs.get(id) as StorySpec, i + 1, "impl");
	});
	draft.order = waves.flat();
	draft.phase = "awaiting-approval";
	const summary = waves.map((ids, i) => `wave ${i + 1}: ${ids.join(", ")}`).join("; ");
	return [{ type: "notify", text: `Split into ${draft.order.length} stories (${summary}). Report them to the user and wait for approval.` }];
}

function applyIssues(draft: EpicState, result: IssuesResult): Effect[] {
	const missing = draft.order.filter((id) => result.stories[id] === undefined);
	if (missing.length > 0) {
		return [{ type: "notify", text: `The issue writer gave no issue for stories ${missing.join(", ")}. The epic stays at issues; spawn issues again.` }];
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
