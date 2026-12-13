// Story scheduling and the user's story commands. epic.ts re-exports the public functions, so import them from there.
import {
	activeCount,
	checkSpawn,
	INACTIVE,
	isStageKey,
	limitOf,
	loopRule,
	notify,
	passFrom,
	startTests,
	storyOf,
	who,
	type Effect,
	type EpicState,
	type Step,
	type StoryStage,
	type StoryState,
} from "./epic.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** Every story is done, dropped or blocked: the epic moves to the curator, or ends. */
function finishIfComplete(draft: EpicState, config: WorkflowConfig): Effect[] {
	const settled = (id: string) => ["done", "dropped", "blocked"].includes(draft.stories[id].stage);
	if (draft.phase !== "running" || !draft.order.every(settled)) return [];
	draft.phase = config.curator ? "curate" : "done";
	const next = config.curator ? `Spawn ${who(config, "curator")} next.` : "The epic is done.";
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
		if (!isStageKey(s.stage) || !checkSpawn(state, config, s.stage, id, auto).ok) continue;
		const ports = s.stage === "proof" ? (s.plan?.ports ?? []) : [];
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
 * `pass` moves on as if the stage that got stuck had passed and clears that loop's rounds, `retry` grants `n` more rounds
 * and returns to the loop's author (or, for a story stuck without a test command, runs the tests again).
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
		delete s.testsPending;
		const blocked = blockDependents(draft);
		const also = blocked.length > 0 ? ` Blocked until dropped or re-planned: ${blocked.join(", ")}.` : "";
		return { state: draft, effects: [notify(`Story ${id} was dropped.${also}`), ...finishIfComplete(draft, config)] };
	}

	if (s.stage !== "stuck" || !s.stuckAt) {
		throw new Error(`Story ${id} is not stuck (it is at ${s.stage}). /story ${id} pass and retry resolve a stuck story.`);
	}
	const { loop, stage, tests, commit, noResult } = s.stuckAt;
	delete s.stuckAt;
	delete s.stuckReason;
	if (action === "retry" && tests) {
		s.stage = stage as StoryStage;
		return { state: draft, effects: [notify(`Story ${id}: running its tests again.`), ...startTests(draft, id)] };
	}
	if (noResult && action === "retry") {
		s.stage = stage as StoryStage;
		return { state: draft, effects: [notify(`Story ${id} is back at ${stage}. Spawn ${who(config, stage)}.`)] };
	}
	if (commit || noResult) {
		// The author left its work uncommitted (or a run never gave a result): retry runs it again, pass takes the work as it is.
		s.stage = stage as StoryStage;
		if (action === "retry") {
			s.extraRounds[loop] = (s.extraRounds[loop] ?? 0) + n;
			const text = `Story ${id} has ${n} more ${loop} round(s), ${limitOf(config, s, loop)} in all. Spawn ${who(config, stage)} to commit its work.`;
			return { state: draft, effects: [notify(text)] };
		}
		s.rounds[loop] = 0;
		// Code and deslop work still gets its test run.
		const effects = stage === "code" || stage === "deslop" ? startTests(draft, id) : passFrom(draft, config, id, stage);
		return { state: draft, effects: [...effects, notify(`The user passed story ${id} at ${stage}; it is now at ${s.stage}.`)] };
	}
	const rule = loopRule(stage);
	if (action === "retry") {
		s.extraRounds[loop] = (s.extraRounds[loop] ?? 0) + n;
		s.stage = rule.author as StoryStage;
		if (rule.fixFor) s.fixFor = rule.fixFor;
		const text = `Story ${id} has ${n} more ${loop} round(s), ${limitOf(config, s, loop)} in all. Spawn ${who(config, rule.author)}.`;
		return { state: draft, effects: [notify(text)] };
	}
	// The user accepted this loop's work, so its rounds start over: a later stage counting the same loop is not stuck.
	s.rounds[loop] = 0;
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

/**
 * Records an opened PR. A ready PR finishes a story at pr. A draft PR is recorded only for a story at pr or stuck,
 * and the story stays where it is; for any other story it is ignored.
 */
export function recordPr(state: EpicState, config: WorkflowConfig, id: string, url: string, draft: boolean): Step {
	const s = storyOf(state, id);
	if (!s) throw new Error(`Unknown story ${id}. Stories: ${state.order.join(", ")}.`);
	if (!draft && s.stage !== "pr") throw new Error(`Story ${id} is at ${s.stage}, not pr: no PR is due.`);
	const next = structuredClone(state);
	if (draft && s.stage !== "pr" && s.stage !== "stuck") return { state: next, effects: [] };
	const story = next.stories[id];
	story.prUrl = url;
	story.draft = draft;
	if (draft) return { state: next, effects: [] };
	story.stage = "done";
	return { state: next, effects: finishIfComplete(next, config) };
}
