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
	/** While paused, holds are recorded and nothing is emitted: see pause(). */
	private paused = false;
	private ticket = 0;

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

	/**
	 * Stops emitting until the returned function is called, which emits every hold once. A new Pi runtime (after /new,
	 * /resume, /fork or /reload) loads herdr's extension again with its count at zero, and herdr ignores herdr:blocked until
	 * its own session_start handler has run, which may be after pstack's. Pausing at session_start and resuming after the
	 * handlers have run keeps every hold at exactly one `active: true`. A later pause supersedes an earlier one's resume.
	 */
	pause(): () => void {
		this.paused = true;
		const mine = ++this.ticket;
		return () => {
			if (this.ticket !== mine || !this.paused) return;
			this.paused = false;
			this.replay();
		};
	}

	/** Forgets the open question boxes without emitting: their runtime is gone, and so is herdr's count of them. */
	clearPrompts(): void {
		this.prompts.length = 0;
	}

	/** Emits every hold again: after a /reload herdr's count starts at zero. */
	replay(): void {
		for (const label of this.prompts) this.up(label);
		if (this.held !== undefined) this.up(this.held);
	}

	private up(label: string): void {
		if (!this.paused) this.send({ active: true, label });
	}

	private down(): void {
		if (!this.paused) this.send({ active: false });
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
	return typeof holder?.prompt === "function" && typeof holder.waiting === "function" && typeof holder.replay === "function" && typeof holder.pause === "function" && typeof holder.clearPrompts === "function";
}
