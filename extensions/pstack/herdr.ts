// Tells herdr (a terminal multiplexer that shows each Pi pane as working, idle or blocked) when pstack waits on the user.
// herdr's Pi integration counts herdr:blocked events, { active: true, label } up and { active: false } down, and shows the
// pane as blocked while the count is above zero, with the latest label. pstack only emits these events.

export const HERDR_BLOCKED = "herdr:blocked";

const MAX_LABEL = 200;
const PROMPT_LABEL = "pstack: waiting for your answer";

/** One line of at most MAX_LABEL characters: every run of whitespace, newlines included, becomes one space. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL).trimEnd();
}

/**
 * What pstack holds on herdr: one hold per open question box, and at most one label for what the epic waits on the user
 * for. `emit` is pi.events.emit of the live session. Every change is balanced: each `active: true` has one later `active: false`.
 */
export class HerdrBlocked {
	/** The label of each open question box, oldest first. */
	private readonly prompts: string[] = [];
	private held: string | undefined;

	constructor(private readonly emit: (event: string, data: unknown) => void) {}

	/** One question box opened or closed. A close with no open box is ignored, so the count never goes below zero. */
	prompt(open: boolean, title?: string): void {
		if (open) {
			const label = oneLine(title ?? "") || PROMPT_LABEL;
			this.prompts.push(label);
			this.up(label);
		} else if (this.prompts.pop() !== undefined) this.down();
	}

	/** What the epic waits on the user for; undefined for nothing. Emits only when it changes, releasing the old hold first. */
	waiting(label: string | undefined): void {
		const next = label === undefined ? undefined : oneLine(label) || PROMPT_LABEL;
		if (next === this.held) return;
		if (this.held !== undefined) this.down();
		this.held = next;
		if (next !== undefined) this.up(next);
	}

	/** Emits every hold again: after a /reload herdr's count starts at zero. */
	replay(): void {
		for (const label of this.prompts) this.up(label);
		if (this.held !== undefined) this.up(this.held);
	}

	private up(label: string): void {
		this.send({ active: true, label });
	}

	private down(): void {
		this.send({ active: false });
	}

	private send(data: { active: boolean; label?: string }): void {
		try {
			this.emit(HERDR_BLOCKED, data);
		} catch {
			// herdr is a convenience: a failed emit must not break pstack.
		}
	}
}

/** Whether `value` is a holder, by shape: a core made by an older pstack has none, and a reload may bring another copy of this module. */
export function isHerdrBlocked(value: unknown): value is HerdrBlocked {
	const holder = value as Partial<HerdrBlocked> | undefined;
	return typeof holder?.prompt === "function" && typeof holder.waiting === "function" && typeof holder.replay === "function";
}
