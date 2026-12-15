// The time a story and an epic still take: their remaining steps, by how long each step took before. Waiting on the user
// (an approval, a merge, a stuck story) is left out.
import { INACTIVE, proofSkipped, stepForPhase, type EpicState } from "./epic.ts";
import { type Range, runLeft, type Timings } from "./estimate.ts";
import type { SubagentRun } from "./runner.ts";
import { agentsOf, appliesTo, FAILING_KINDS, failTarget, type Step } from "./steps.ts";

/** What a step takes; undefined with no history at all. A step with no agent (a check, the PR) counts as no time. */
const usual = (step: Step, timings: Timings): number | undefined => (agentsOf(step).length === 0 ? 0 : timings.step(step.id));

/** What the step in progress still takes: its runs' own estimates, else its usual time less what they have used. */
function current(step: Step, story: string | undefined, runs: readonly SubagentRun[], timings: Timings, now: number): Range | undefined {
	const whole = usual(step, timings);
	const live = runs.filter((run) => run.status === "running" && run.story === story && run.stage === step.id);
	if (live.length === 0) return whole === undefined ? undefined : { low: whole, high: whole };
	const each = live.map((run): Range | undefined => {
		const left = runLeft(run, timings, now);
		if (left === "overdue") return { low: 0, high: 0 };
		if (typeof left === "object") return left;
		if (whole === undefined) return undefined;
		const rest = Math.max(0, whole - (now - run.startedAt));
		return { low: rest, high: rest };
	});
	if (each.some((range) => range === undefined)) return undefined;
	// A panel's reviewers run side by side: the slowest counts.
	return { low: Math.max(...each.map((range) => (range as Range).low)), high: Math.max(...each.map((range) => (range as Range).high)) };
}

/**
 * The time left of a story. Low: each remaining step passes the first time. High: each remaining check fails once more and
 * its fix runs. Undefined for a settled or stuck story, and while there is no history to go by.
 */
export function storyLeft(state: EpicState, id: string, runs: readonly SubagentRun[], timings: Timings, now: number): Range | undefined {
	const s = state.stories[id];
	if (INACTIVE.has(s.stage)) return undefined;
	// Before it has a plan, a story may still get a proof.
	const skipped = (step: Step) => s.plan !== undefined && proofSkipped(step, s);
	const steps = state.steps.story.filter((step) => appliesTo(step, state.size, s.risky) && (step.id === s.stage || !skipped(step)));
	const at = steps.findIndex((step) => step.id === s.stage);
	if (at < 0) return undefined;
	const later = steps.slice(s.fixFor ? steps.findIndex((step) => step.id === s.fixFor) : at + 1);
	const first = s.testsPending ? { low: 0, high: 0 } : current(steps[at], id, runs, timings, now);
	const times = new Map(steps.map((step) => [step.id, usual(step, timings)]));
	if (!first || [...times.values()].includes(undefined)) return undefined;
	const time = (step: Step) => times.get(step.id) as number;
	const gap = timings.gap();
	const sum = (list: Step[]) => list.reduce((total, step) => total + time(step) + gap, 0);

	/** One failed round of `step`: its fix, and every step up to it again unless the fix comes straight back. */
	const round = (step: Step): number => {
		if (!FAILING_KINDS.has(step.kind)) return 0;
		const to = steps.findIndex((other) => other.id === step.id);
		const from = steps.findIndex((other) => other.id === failTarget(state.steps, step.id));
		if (from < 0 || from >= to) return sum([step]);
		return sum(step.afterFix === "return" ? [steps[from], step] : steps.slice(from, to + 1));
	};
	const rounds = [steps[at], ...later].reduce((total, step) => total + round(step), 0);
	return { low: first.low + sum(later), high: first.high + sum(later) + rounds };
}

/** When the last story ends if each starts as soon as those it needs are through and one of `parallel` places is free. */
function lastEnd(state: EpicState, left: ReadonlyMap<string, number>, parallel: number): number {
	const places = Array.from({ length: Math.max(1, parallel) }, () => 0);
	const ends = new Map<string, number>();
	const started = (id: string) => (state.stories[id].started ? 0 : 1);
	const waiting = [...left.keys()].sort((a, b) => started(a) - started(b));
	while (waiting.length > 0) {
		const open = waiting.findIndex((id) => !state.stories[id].spec.dependsOn.some((dep) => waiting.includes(dep)));
		// The graph has no cycles; taking the first keeps a broken one from looping.
		const [id] = waiting.splice(Math.max(0, open), 1);
		const place = places.indexOf(Math.min(...places));
		const start = Math.max(places[place], ...state.stories[id].spec.dependsOn.map((dep) => ends.get(dep) ?? 0));
		places[place] = start + (left.get(id) as number);
		ends.set(id, places[place]);
	}
	return Math.max(0, ...ends.values());
}

/** The time left of the whole epic, once it has stories. Undefined when nothing is left, or while there is no history to go by. */
export function epicLeft(state: EpicState, parallel: number, runs: readonly SubagentRun[], timings: Timings, now: number): Range | undefined {
	if (state.phase === "done" || state.order.length === 0) return undefined;
	const project = state.steps.project.filter((step) => appliesTo(step, state.size, false));
	const curate = project.find((step) => step.kind === "curate");
	const total: Range = { low: 0, high: 0 };
	const add = (range: Range | undefined): boolean => {
		if (!range) return false;
		total.low += range.low;
		total.high += range.high;
		return true;
	};
	const whole = (step: Step): Range | undefined => {
		const time = usual(step, timings);
		return time === undefined ? undefined : { low: time, high: time };
	};
	if (state.phase === "curate") return curate && current(curate, undefined, runs, timings, now);

	if (state.phase !== "running") {
		const active = stepForPhase(state, state.phase);
		const at = project.findIndex((step) => (active ? step.id === active.id : step.kind === "approval"));
		if (active && !add(current(active, undefined, runs, timings, now))) return undefined;
		for (const step of project.slice(at + 1)) if (step.kind !== "curate" && !add(whole(step))) return undefined;
	}
	const open = state.order.filter((id) => state.stories[id] && !INACTIVE.has(state.stories[id].stage));
	const left = new Map(open.map((id) => [id, storyLeft(state, id, runs, timings, now)]));
	if ([...left.values()].includes(undefined)) return undefined;
	const ends = (end: "low" | "high") => lastEnd(state, new Map([...left].map(([id, range]) => [id, (range as Range)[end]])), parallel);
	add({ low: ends("low"), high: ends("high") });
	if (curate && !add(whole(curate))) return undefined;
	return open.length > 0 || curate ? total : undefined;
}
