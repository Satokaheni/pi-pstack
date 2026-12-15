// Story scheduling and the user's story commands. epic.ts re-exports the public functions, so import them from there.
import { appliesTo, counterFor, failTarget, findStep, phaseOf } from "./steps.ts";
import {
	activeCount,
	afterWrite,
	checkSpawn,
	commitsWork,
	expectedStage,
	INACTIVE,
	limitOf,
	notify,
	passFrom,
	phaseAfter,
	startCheck,
	startTests,
	stepForPhase,
	stepOf,
	storyOf,
	who,
	type Effect,
	type EpicState,
	type Step,
	type StoryState,
} from "./epic.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** Every story is done, dropped or blocked: the epic moves to the curator, or ends. */
function finishIfComplete(draft: EpicState): Effect[] {
	const settled = (id: string) => ["done", "dropped", "blocked"].includes(draft.stories[id].stage);
	if (draft.phase !== "running" || !draft.order.every(settled)) return [];
	const curate = draft.steps.project.find((step) => step.kind === "curate" && appliesTo(step, draft.size, false));
	draft.phase = curate ? phaseOf(curate) : "done";
	const next = curate ? `Spawn ${who(draft, curate.id)} next.` : "The epic is done.";
	return [notify(`Every story is done, dropped or blocked. ${next}`)];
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
 * `busy` holds ports in use outside this check. A story at proof waits while any of its ports is busy
 * or held by a proof listed before it.
 */
export function readyStories(
	state: EpicState,
	config: WorkflowConfig,
	mergedPrs: ReadonlySet<string>,
	busy: ReadonlySet<number>,
	auto: boolean,
): string[] {
	const ready: string[] = [];
	const held = new Set(busy);
	let free = config.maxParallelStories - activeCount(state);
	for (const id of state.order) {
		const s = state.stories[id];
		const step = findStep(state.steps, s.stage);
		if (!step || !checkSpawn(state, config, s.stage, id, auto).ok) continue;
		const ports = step.kind === "proof" ? (s.plan?.ports ?? []) : [];
		if (ports.some((p) => held.has(p))) continue;
		if (!s.started) {
			if (free <= 0 || unmergedDeps(state, s, mergedPrs).length > 0) continue;
			free--;
		}
		for (const p of ports) held.add(p);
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

/** The project counters /story takes in place of a story id: the steps a project review sends its work back to. */
const projectCounters = (state: EpicState): string[] =>
	state.steps.project.filter((step) => step.kind === "review").map((step) => counterFor(state.steps, step.id));

function loopCommand(state: EpicState, counter: string, action: "pass" | "retry" | "drop", n: number): Step {
	if (action === "drop") throw new Error(`The ${counter} loop cannot be dropped. Use /story ${counter} retry [n] or /story ${counter} pass.`);
	const rounds = state.rounds[counter] ?? 0;
	const limit = limitOf(state, state, counter);
	const at = stepForPhase(state, state.phase);
	if (!at || (at.id !== counter && counterFor(state.steps, at.id) !== counter) || rounds < limit) {
		throw new Error(`The ${counter} loop is not stuck (the epic is at ${state.phase}, ${rounds} of ${limit} rounds used).`);
	}
	const draft = structuredClone(state);
	if (action === "pass") {
		draft.phase = phaseAfter(draft, state.steps.project.indexOf(at));
		return { state: draft, effects: [notify(`The user accepted the ${counter}. The next stage is ${expectedStage(draft, draft.phase)}.`)] };
	}
	draft.extraRounds[counter] = (draft.extraRounds[counter] ?? 0) + n;
	draft.phase = phaseOf(stepOf(draft, counter));
	return { state: draft, effects: [notify(`The ${counter} loop has ${n} more round(s). Spawn ${who(draft, counter)} with the open findings.`)] };
}

/**
 * The user's `/story <id> pass|retry [n]|drop`. `pass` and `retry` resolve a stuck story (or, with the id of a project
 * counter such as `spec`, a stuck project loop): `pass` moves on as if the step that got stuck had passed and clears that
 * counter's rounds, `retry` grants `n` more rounds and returns to the failed step's fail target (or, for a story stuck
 * without a test command, runs the tests again).
 * `drop` drops a story that is not done and blocks the stories that depend on it.
 */
export function storyCommand(state: EpicState, config: WorkflowConfig, id: string, action: "pass" | "retry" | "drop", n = 1): Step {
	if (!Number.isInteger(n) || n < 1) throw new Error(`The number of rounds must be a whole number of at least 1 (got ${n}).`);
	if (projectCounters(state).includes(id)) return loopCommand(state, id, action, n);
	if (!storyOf(state, id)) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	const draft = structuredClone(state);
	const s = draft.stories[id];

	if (action === "drop") {
		if (s.stage === "done" || s.stage === "dropped") throw new Error(`Story ${id} is ${s.stage} and cannot be dropped.`);
		s.stage = "dropped";
		delete s.stuckAt;
		delete s.testsPending;
		delete s.checkPending;
		// Nothing is left to choose for a run a restart cut off: the story no longer waits on the user for it.
		s.running = s.running.filter((run) => !s.cutOff?.includes(run));
		delete s.cutOff;
		const blocked = blockDependents(draft);
		const also = blocked.length > 0 ? ` Blocked until dropped or re-planned: ${blocked.join(", ")}.` : "";
		return { state: draft, effects: [notify(`Story ${id} was dropped.${also}`), ...finishIfComplete(draft)] };
	}

	if (s.stage !== "stuck" || !s.stuckAt) {
		throw new Error(`Story ${id} is not stuck (it is at ${s.stage}). /story ${id} pass and retry resolve a stuck story.`);
	}
	const { loop, stage, tests, commit, noResult } = s.stuckAt;
	delete s.stuckAt;
	delete s.stuckReason;
	if (action === "retry" && tests) {
		s.stage = stage;
		if (stepOf(draft, stage).kind === "check") {
			return { state: draft, effects: [notify(`Story ${id}: running its ${stage} check again.`), ...startCheck(draft, id, stage)] };
		}
		return { state: draft, effects: [notify(`Story ${id}: running its tests again.`), ...startTests(draft, id)] };
	}
	if (noResult && action === "retry") {
		s.stage = stage;
		return { state: draft, effects: [notify(`Story ${id} is back at ${stage}. Spawn ${who(draft, stage)}.`)] };
	}
	if (commit || noResult) {
		// The author left its work uncommitted (or a run never gave a result): retry runs it again, pass takes the work as it is.
		s.stage = stage;
		if (action === "retry") {
			s.extraRounds[loop] = (s.extraRounds[loop] ?? 0) + n;
			const text = `Story ${id} has ${n} more ${loop} round(s), ${limitOf(draft, s, loop)} in all. Spawn ${who(draft, stage)} to commit its work.`;
			return { state: draft, effects: [notify(text)] };
		}
		s.rounds[loop] = 0;
		// Work from a tested write step still gets its test run.
		const effects = commitsWork(draft, stage) ? afterWrite(draft, id, stage) : passFrom(draft, id, stage);
		return { state: draft, effects: [...effects, notify(`The user passed story ${id} at ${stage}; it is now at ${s.stage}.`)] };
	}
	const target = failTarget(draft.steps, stage);
	const returns = stepOf(draft, stage).afterFix === "return";
	if (action === "retry") {
		s.extraRounds[loop] = (s.extraRounds[loop] ?? 0) + n;
		s.stage = target;
		if (returns) s.fixFor = stage;
		const text = `Story ${id} has ${n} more ${loop} round(s), ${limitOf(draft, s, loop)} in all. Spawn ${who(draft, target)}.`;
		return { state: draft, effects: [notify(text)] };
	}
	// The user accepted this loop's work, so its rounds start over: a later stage counting the same loop is not stuck.
	s.rounds[loop] = 0;
	if (returns) delete s.fixFor;
	s.stage = stage;
	const effects = passFrom(draft, id, stage);
	return { state: draft, effects: [...effects, notify(`The user passed story ${id} at ${stage}; it is now at ${s.stage}.`)] };
}

/** Flags a story for the steps with `when: "risky"` (or clears the flag). */
export function setRisky(state: EpicState, id: string, risky: boolean): EpicState {
	if (!storyOf(state, id)) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	const draft = structuredClone(state);
	draft.stories[id].risky = risky;
	return draft;
}

/**
 * Records an opened PR. A ready PR finishes a story at its pr step. A draft PR is recorded only for a story at its pr step or stuck,
 * and the story stays where it is; for any other story it is ignored.
 */
export function recordPr(state: EpicState, config: WorkflowConfig, id: string, url: string, draft: boolean): Step {
	const s = storyOf(state, id);
	if (!s) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	const atPr = findStep(state.steps, s.stage)?.kind === "pr";
	if (!draft && !atPr) throw new Error(`Story ${id} is at ${s.stage}, not its pr step: no PR is due.`);
	const next = structuredClone(state);
	if (draft && !atPr && s.stage !== "stuck") return { state: next, effects: [] };
	const story = next.stories[id];
	story.prUrl = url;
	story.draft = draft;
	if (draft) return { state: next, effects: [] };
	story.stage = "done";
	return { state: next, effects: finishIfComplete(next) };
}
