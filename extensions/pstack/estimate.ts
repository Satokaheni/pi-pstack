// The time a run still takes: the turns its agent says are left, made into time by the run's own pace and corrected by how
// far off earlier estimates were. Earlier runs are kept in a small file, with no text of any task.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { withRetry } from "./owners.ts";
import { slugify, type SubagentRun } from "./runner.ts";

const MINUTE = 60_000;
/** How long one turn may last past the estimate, such as writing a long report. */
const GRACE = 5 * MINUTE;
/** A longer pause between two runs of a story was the user's: an approval, a retry, a night. */
const LONGEST_GAP = 15 * MINUTE;
/** More turns than any run takes, so one wild number cannot fill the row. */
const MAX_TURNS = 1000;
/** Earlier runs a correction, a pace, a pause or a kind's usual time needs. */
const ENOUGH = 3;
const RECENT = 20;
/** What the pace of earlier runs weighs against the run's own turns. */
const PRIOR_TURNS = 5;
const KEEP = 500;

/** What an agent said is left of its whole task, in its own turns. */
export interface Estimate {
	/** The turns the run had made when it said so. */
	turn: number;
	/** When it said so. */
	at: number;
	min: number;
	max: number;
	/** Set when the expected total moved by more than a quarter. */
	trend?: "up" | "down";
	/** The agent's reason for that move. */
	note?: string;
}

/** Milliseconds. */
export interface Range {
	low: number;
	high: number;
}

/** "estimating": too early to say. "overdue": past the end it was given. */
export type TimeLeft = Range | "estimating" | "overdue";

/** One line of the history: a finished run, or the pause between two runs of a story. */
export interface Timing {
	kind: string;
	model?: string;
	turns: number;
	ms: number;
	/** Milliseconds of the run's middle turn. */
	turn?: number;
	/** The time that was really left, divided by that of the turns the agent said. */
	ratio?: number;
}

const GAP = "gap";
const STEP = "step:";

const middle = (estimate: Estimate): number => (estimate.min + estimate.max) / 2;

/** The estimate in a report_step call made at `at`, after `turn` turns; undefined when it gives none. */
export function estimateFrom(args: Record<string, unknown>, turn: number, at: number, earlier?: Estimate): Estimate | undefined {
	const read = (value: unknown) => (typeof value === "number" && value >= 0 ? Math.min(value, MAX_TURNS) : undefined);
	const one = read(args.turns_left_min) ?? read(args.turns_left_max);
	if (one === undefined) return undefined;
	const other = read(args.turns_left_max) ?? one;
	const estimate: Estimate = { turn, at, min: Math.min(one, other), max: Math.max(one, other) };
	if (!earlier) return estimate;
	const change = (turn + middle(estimate)) / Math.max(1, earlier.turn + middle(earlier));
	const trend = change > 1.25 ? "up" : change < 0.75 ? "down" : undefined;
	if (!trend) return estimate;
	const note = typeof args.estimate_note === "string" ? args.estimate_note.replace(/\s+/g, " ").trim().slice(0, 80) : "";
	return { ...estimate, trend, ...(note ? { note } : {}) };
}

let playbooks: Set<string> | undefined;
/** Whether pstack has this playbook. Any other name is the agent's own words, which may be about the task. */
function isPlaybook(name: string): boolean {
	if (!playbooks) {
		try {
			playbooks = new Set(readdirSync(fileURLToPath(new URL("../../skills/poteto-mode/playbooks", import.meta.url))).map((file) => parse(file).name));
		} catch {
			playbooks = new Set();
		}
	}
	return playbooks.has(name);
}

/** What a run is timed with: its step in an epic, else its playbook, else its role or agent. */
export function kindOf(run: SubagentRun): string {
	if (run.role && run.stage && run.stage !== "duck") return `${STEP}${run.stage}`;
	const playbook = slugify(run.step?.playbook ?? "");
	return `own:${isPlaybook(playbook) ? playbook : slugify(run.role ?? run.agent)}`;
}

/** The value at `share` (0 to 1) of the sorted values. */
function quantile(values: number[], share: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (sorted.length - 1) * share;
	const below = sorted[Math.floor(at)];
	return below + (sorted[Math.ceil(at)] - below) * (at % 1);
}

/** What a usual turn of the run took. The middle one: a turn that waits for a helper or a long test says nothing about the next. */
const usualTurn = (run: SubagentRun): number | undefined => (run.turnMs?.length ? quantile(run.turnMs, 0.5) : undefined);

/** How far off the run's estimates were, in time, so the long turns count here: the geometric mean over those with turns after them. */
function ratioOf(run: SubagentRun, turn: number | undefined): number | undefined {
	const end = run.endedAt;
	if (!turn || end === undefined) return undefined;
	const logs = (run.estimates ?? []).filter((e) => middle(e) >= 1 && run.turns > e.turn && end > e.at).map((e) => Math.log((end - e.at) / (middle(e) * turn)));
	return logs.length > 0 ? Math.round(Math.exp(logs.reduce((sum, each) => sum + each, 0) / logs.length) * 100) / 100 : undefined;
}

function isTiming(row: unknown): row is Timing {
	const r = row as Timing | null;
	const size = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
	return typeof r?.kind === "string" && size(r.turns) && size(r.ms) && (r.turn === undefined || size(r.turn)) && (r.model === undefined || typeof r.model === "string") && (r.ratio === undefined || (size(r.ratio) && r.ratio > 0));
}

/** How long earlier runs on this computer took. Without a file it remembers only this process's runs. */
export class Timings {
	private rows: Timing[] = [];
	/** Answers since the last row: the dashboard asks for them at every redraw. */
	private readonly answers = new Map<string, number | undefined>();
	private failed = false;

	constructor(
		private readonly file: string | undefined,
		private readonly log: (line: string) => void = () => {},
	) {
		if (file === undefined) return;
		let lines: string[];
		try {
			lines = withRetry(() => readFileSync(file, "utf8")).split("\n").filter((line) => line.trim());
		} catch {
			return; // No history yet.
		}
		this.rows = lines.flatMap((line) => {
			try {
				const row: unknown = JSON.parse(line);
				return isTiming(row) ? [row] : [];
			} catch {
				return [];
			}
		}).slice(-KEEP);
		// Another window may add a line meanwhile: losing one timing does not matter.
		if (lines.length > 2 * KEEP) this.write(() => writeFileSync(file, this.rows.map((row) => `${JSON.stringify(row)}\n`).join("")));
	}

	get count(): number {
		return this.rows.length;
	}

	add(row: Timing): void {
		this.rows.push(row);
		if (this.rows.length > KEEP) this.rows.shift();
		this.answers.clear();
		const { file } = this;
		if (file === undefined) return;
		this.write(() => {
			mkdirSync(dirname(file), { recursive: true });
			appendFileSync(file, `${JSON.stringify(row)}\n`);
		});
	}

	private write(act: () => void): void {
		try {
			act();
		} catch (error) {
			if (!this.failed) this.log(`pstack could not save how long runs take: ${error instanceof Error ? error.message : String(error)}`);
			this.failed = true;
		}
	}

	/** Keeps every run of the manager that finishes from now on. Returns what stops it. */
	watch(manager: { readonly runs: readonly SubagentRun[]; subscribe(listener: () => void): () => void }): () => void {
		const seen = new WeakSet<SubagentRun>(manager.runs);
		return manager.subscribe(() => {
			for (const run of manager.runs) {
				if (seen.has(run)) continue;
				seen.add(run);
				this.paused(run, manager.runs);
				void run.done.then(() => this.finished(run));
			}
		});
	}

	private paused(run: SubagentRun, runs: readonly SubagentRun[]): void {
		if (run.story === undefined || run.continued) return;
		// The only story of every small epic is s1.
		const others = runs.slice(0, runs.indexOf(run)).filter((other) => other.story === run.story && other.epic === run.epic);
		// A panel's reviewers run side by side: only the first of them ends the pause.
		if (others.some((other) => other.endedAt === undefined)) return;
		const last = Math.max(...others.map((other) => other.endedAt as number));
		const ms = run.startedAt - last;
		if (ms >= 0 && ms <= LONGEST_GAP) this.add({ kind: GAP, turns: 0, ms });
	}

	private finished(run: SubagentRun): void {
		if (run.status !== "done" || run.continued || run.endedAt === undefined) return;
		const turn = usualTurn(run);
		// No turns, or a run of an older pstack's manager (kept over a /reload), which does not mark continued ones.
		if (turn === undefined) return;
		const ratio = ratioOf(run, turn);
		this.add({ kind: kindOf(run), ...(run.model ? { model: run.model } : {}), turns: run.turns, ms: run.endedAt - run.startedAt, turn, ...(ratio === undefined ? {} : { ratio }) });
	}

	/** `value` at `share` of the newest rows of the first group that has at least `least` of them. */
	private ask(key: string, groups: ((row: Timing) => boolean)[], value: (row: Timing) => number | undefined, least: number, share = 0.5): number | undefined {
		if (this.answers.has(key)) return this.answers.get(key);
		let answer: number | undefined;
		for (const group of groups) {
			const values = this.rows.filter(group).map(value).filter((each) => each !== undefined).slice(-RECENT);
			if (values.length < least) continue;
			answer = quantile(values, share);
			break;
		}
		this.answers.set(key, answer);
		return answer;
	}

	private alike(run: SubagentRun): { key: string; groups: ((row: Timing) => boolean)[] } {
		const kind = kindOf(run);
		const { model } = run;
		return { key: `${kind} ${model}`, groups: [(row) => row.kind === kind && row.model === model, (row) => row.kind !== GAP && row.model === model] };
	}

	/** Milliseconds a usual turn took in earlier runs like this one. */
	pace(run: SubagentRun): number | undefined {
		const { key, groups } = this.alike(run);
		return this.ask(`pace ${key}`, groups, (row) => row.turn, ENOUGH);
	}

	/** What to multiply an agent's estimate by, once there are enough earlier runs. */
	factor(run: SubagentRun): number | undefined {
		const { key, groups } = this.alike(run);
		const ratio = this.ask(`ratio ${key}`, groups, (row) => row.ratio, ENOUGH);
		return ratio === undefined ? undefined : Math.min(8, Math.max(0.25, ratio));
	}

	/** The middle half of what earlier runs of this run's kind took. General runs have nothing in common. */
	usual(run: SubagentRun): Range | undefined {
		const kind = kindOf(run);
		if (kind === "own:general" || run.continued) return undefined;
		const at = (share: number) => this.ask(`usual ${share} ${kind}`, [(row) => row.kind === kind], (row) => row.ms, ENOUGH, share);
		const [low, high] = [at(0.25), at(0.75)];
		return low === undefined || high === undefined ? undefined : { low, high };
	}

	/** What an epic's step usually takes, or any step while this one has not run yet. */
	step(id: string): number | undefined {
		return this.ask(`step ${id}`, [(row) => row.kind === `${STEP}${id}`, (row) => row.kind.startsWith(STEP)], (row) => row.ms, 1);
	}

	/** The usual pause between two runs of a story: its tests, and the orchestrator's own turns. */
	gap(): number {
		return this.ask("gap", [(row) => row.kind === GAP], (row) => row.ms, ENOUGH) ?? 0;
	}
}

/** How long a running run still takes; undefined when there is nothing to say. */
export function runLeft(run: SubagentRun, timings: Timings, now: number): TimeLeft | undefined {
	if (run.status !== "running") return undefined;
	const estimate = run.estimates?.at(-1);
	if (!estimate) {
		const usual = timings.usual(run);
		const spent = now - run.startedAt;
		if (usual) return usual.high - spent < -MINUTE ? "overdue" : { low: Math.max(0, usual.low - spent), high: Math.max(0, usual.high - spent) };
		return run.turns < 10 ? "estimating" : undefined;
	}
	const prior = timings.pace(run);
	const own = usualTurn(run);
	if (run.turnAt === undefined || own === undefined || (prior === undefined && run.turns < ENOUGH)) return "estimating";
	const blend = (turn: number) => (prior === undefined ? turn : (run.turns * turn + PRIOR_TURNS * prior) / (run.turns + PRIOR_TURNS));
	const pace = blend(own);
	const factor = timings.factor(run);
	const allowed = run.turnLimit ? Math.max(0, run.turnLimit - run.turns) : Number.POSITIVE_INFINITY;
	if (factor !== undefined) {
		// The correction is one of time, long turns included, so the time since the estimate counts in full.
		const left = (said: number) => Math.min(said * factor * pace - (now - estimate.at), allowed * Math.max(1, factor) * pace);
		if (left(estimate.max) < -Math.max(GRACE, pace)) return "overdue";
		return { low: Math.max(0, left(estimate.min)), high: Math.max(0, left(estimate.max)) };
	}
	const turnsLeft = (said: number) => Math.min(said - (run.turns - estimate.turn), allowed);
	const [low, high] = [turnsLeft(estimate.min), turnsLeft(estimate.max)];
	const inTurn = now - run.turnAt;
	if (high < -1 || (high <= 0 && inTurn > GRACE)) return "overdue";
	// The turn in progress counts down by one usual turn at most: a long one says nothing about the turns after it.
	const time = (turns: number, each: number) => Math.max(0, turns * each - Math.min(inTurn, pace));
	// One long turn may be the only one. After several, the high end expects more of them.
	const turns = run.turnMs ?? [];
	const others = turns.length > 1 ? (turns.reduce((sum, ms) => sum + ms, 0) - Math.max(...turns)) / (turns.length - 1) : own;
	return { low: time(low, pace), high: time(high, Math.max(pace, blend(others))) };
}

/** `~15–25 min`, `~40 min–2 h`. */
function rangeText({ low, high }: Range): string {
	const minutes = (ms: number) => {
		const m = Math.max(1, Math.round(ms / MINUTE));
		return m < 10 ? m : Math.round(m / 5) * 5;
	};
	const hours = (ms: number) => Math.round(ms / MINUTE / 30) / 2;
	if (high >= 90 * MINUTE) {
		if (low < 60 * MINUTE) return `~${minutes(low)} min–${hours(high)} h`;
		return hours(low) === hours(high) ? `~${hours(high)} h` : `~${hours(low)}–${hours(high)} h`;
	}
	return minutes(low) === minutes(high) ? `~${minutes(high)} min` : `~${minutes(low)}–${minutes(high)} min`;
}

/** The time left as the dashboard shows it. `then`: what follows a range. */
export function leftText(left: TimeLeft | undefined, then = "left"): string | undefined {
	if (left === undefined) return undefined;
	if (left === "estimating") return "estimating…";
	if (left === "overdue") return "taking longer than expected";
	return left.high < MINUTE ? `under 1 min ${then}` : `${rangeText(left)} ${then}`;
}
