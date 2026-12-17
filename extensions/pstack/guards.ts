// What keeps one agent from going round in circles or spending without end: a reminder after identical tool calls in a
// row, and a limit on one subagent's turns and cost.

/** The identical calls in a row that draw a reminder. Past the last, a subagent's turn limit is what stops it. */
const REMIND_AT = [3, 5, 8];
/** Bookkeeping between two calls: it neither counts nor ends a row. */
const NOT_COUNTED = new Set(["todo", "notes", "report_step"]);

/** The value with every object's keys in order, so the same arguments always read the same. */
function ordered(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(ordered);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, each]) => [key, ordered(each)]));
}

/** Counts one agent's identical tool calls in a row. It only advises: a repeat can be right, so no call is ever blocked. */
export class RepeatCalls {
	private last: string | undefined;
	private count = 0;

	/** A new prompt: what came before it is no loop. */
	reset(): void {
		this.last = undefined;
		this.count = 0;
	}

	/** Counts a call. Returns the reminder it draws, if any. */
	note(tool: string, input: unknown): string | undefined {
		if (NOT_COUNTED.has(tool)) return undefined;
		const call = JSON.stringify([tool, ordered(input)]);
		this.count = call === this.last ? this.count + 1 : 1;
		this.last = call;
		if (!REMIND_AT.includes(this.count)) return undefined;
		const made = `pstack: you have made this exact ${tool} call ${this.count} times in a row.`;
		return this.count === REMIND_AT[0]
			? `${made} Use the result you have. If it is not enough, change the arguments or try another way.`
			: `${made} Repeating it is not helping. Do something else, or finish and say what is in the way.`;
	}
}

/** The most turns and US dollars one subagent may use; 0 is no limit. */
export interface SubagentLimits {
	turns: number;
	cost: number;
}

/** Well above what a subagent's task takes, so that reaching one means something is wrong. */
export const DEFAULT_LIMITS: Readonly<SubagentLimits> = { turns: 300, cost: 10 };

/** Why a run must stop now, or undefined while it is under both limits. */
export function limitReached(run: { turns: number; cost: number }, limits: SubagentLimits): string | undefined {
	if (limits.turns > 0 && run.turns >= limits.turns) return `Stopped at its limit of ${limits.turns} turns.`;
	if (limits.cost > 0 && run.cost >= limits.cost) return `Stopped at its limit of $${limits.cost.toFixed(2)}.`;
	return undefined;
}

/** The environment that gives a run's own helpers the same limits. */
export const limitsEnv = (limits: SubagentLimits): Record<string, string> => ({ PSTACK_MAX_TURNS: String(limits.turns), PSTACK_MAX_COST: String(limits.cost) });

/** The limits a subagent was given for the helpers it starts. */
export function limitsFromEnv(env: NodeJS.ProcessEnv): SubagentLimits {
	const read = (value: string | undefined, otherwise: number) => (value && Number(value) >= 0 ? Number(value) : otherwise);
	return { turns: read(env.PSTACK_MAX_TURNS, DEFAULT_LIMITS.turns), cost: read(env.PSTACK_MAX_COST, DEFAULT_LIMITS.cost) };
}
