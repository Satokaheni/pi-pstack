// Working notes: the goal, the decisions with their reasons and the open questions of a session. Each change saves the
// whole notes as a session entry, so they follow the session's branches. A cut of the old conversation drops the calls
// that made them, so each request after one carries them right before the cut's summary, whoever made the cut.
import type { ContextEvent, SessionEntry } from "@earendil-works/pi-coding-agent";

type Message = ContextEvent["messages"][number];

/** The session entry's type, and the type of the message that puts the notes back. */
export const NOTES_ENTRY = "pstack-notes";
/** The most characters the notes may hold: they are in every request after a cut. */
export const MAX_NOTES = 8000;

interface Note {
	id: string;
	text: string;
	/** A decision's reason; undefined for an open question. */
	why?: string;
}

export interface Notes {
	goal?: string;
	items: Note[];
	/** The number the last new note got. Never goes down, so an id means one note for the whole session. */
	last: number;
}

export const NO_NOTES: Notes = { items: [], last: 0 };

export interface NotesChange {
	goal?: string;
	decisions?: { what: string; why: string }[];
	questions?: string[];
	drop?: string[];
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** The notes as the model and the user read them; empty when there are none. */
export function notesText(notes: Notes): string {
	const lines = notes.goal ? [`Goal: ${notes.goal}`] : [];
	const decisions = notes.items.filter((note) => note.why !== undefined);
	const questions = notes.items.filter((note) => note.why === undefined);
	if (decisions.length) lines.push("Decisions:", ...decisions.map((note) => `- ${note.id}: ${note.text.replace(/\.$/, "")}. Why: ${note.why}`));
	if (questions.length) lines.push("Open questions:", ...questions.map((note) => `- ${note.id}: ${note.text}`));
	return lines.join("\n");
}

/** The notes with the change made and what to tell the model, or why none of it is. */
export function changeNotes(notes: Notes, change: NotesChange): { notes: Notes; said: string } | { refused: string } {
	const refused = (why: string) => ({ refused: `Nothing is saved: ${why}` });
	const drop = new Set(change.drop);
	const unknown = [...drop].find((id) => !notes.items.some((note) => note.id === id));
	if (unknown !== undefined) return refused(`there is no note ${unknown}. The notes are ${notes.items.map((note) => note.id).join(", ") || "none"}.`);
	const goal = oneLine(change.goal ?? "");
	const next: Notes = { goal: goal || notes.goal, items: notes.items.filter((note) => !drop.has(note.id)), last: notes.last };
	const added = goal ? ["the goal"] : [];
	const add = (kind: "d" | "q", text: string, why?: string) => {
		const id = `${kind}${++next.last}`;
		next.items.push({ id, text, ...(why === undefined ? {} : { why }) });
		added.push(id);
	};
	for (const decision of change.decisions ?? []) {
		const [what, why] = [oneLine(decision.what), oneLine(decision.why)];
		if (!what) continue;
		if (!why) return refused(`the decision "${what}" needs its why.`);
		add("d", what, why);
	}
	for (const question of change.questions ?? []) {
		const asked = oneLine(question);
		if (asked) add("q", asked);
	}
	const size = notesText(next).length;
	if (size > MAX_NOTES) return refused(`the notes would be ${size} characters, and the most is ${MAX_NOTES}. Drop what no longer matters, or write it shorter.`);
	const named = added.length > 1 ? `${added.slice(0, -1).join(", ")} and ${added.at(-1)}` : added[0];
	const said = [named && `Noted ${named}.`, drop.size > 0 && `Dropped ${[...drop].join(", ")}.`].filter(Boolean).join(" ");
	return { notes: next, said: said || notesText(next) || "No notes yet." };
}

/** The notes at the end of these entries of a session's branch. */
export function notesOf(branch: readonly SessionEntry[]): Notes {
	const entry = branch.findLast((each) => each.type === "custom" && each.customType === NOTES_ENTRY);
	return entry?.type === "custom" && entry.data ? (entry.data as Notes) : NO_NOTES;
}

/**
 * The request's messages with the notes before the summary of the latest cut; undefined when there is nothing to add.
 * Never between the summary and the messages it kept: pi-tuck looks for those in one piece when it has to cut a request
 * that is about to go out, and ends the run when they are not.
 * They are the notes as of that cut: later changes are still in the conversation, and text that stays the same from the
 * moment a cut is saved to the next cut keeps a provider's prompt cache good.
 */
export function withNotesAfterCut(messages: readonly Message[], branch: readonly SessionEntry[], canNote: boolean): Message[] | undefined {
	const at = messages.findLastIndex((message) => message.role === "compactionSummary");
	if (at < 0) return undefined;
	const { timestamp } = messages[at] as { timestamp: number };
	const cut = branch.findLastIndex((entry) => entry.type === "compaction");
	// pi-tuck sends a cut's summary once before it saves the cut. Then no entry matches, and every note so far is from before it.
	const saved = cut >= 0 && new Date(branch[cut].timestamp).getTime() === timestamp;
	const text = notesText(notesOf(saved ? branch.slice(0, cut) : branch));
	if (!text && !canNote) return undefined;
	const content = text
		? `The earlier conversation was cut to a summary, which comes next. These are your working notes from before that cut. You saved them with the notes tool; this is not a new message from the user. The conversation after the summary is newer, so it wins where it differs.\n\n${text}`
		: "The earlier conversation was cut to a summary, which comes next. You had saved no working notes before that cut. This is not a new message from the user. Unless you have done so since, call notes with your next tool call: the goal, the decisions made and why, and the open questions.";
	const message = { role: "custom", customType: NOTES_ENTRY, content, display: false, timestamp } as Message;
	return [...messages.slice(0, at), message, ...messages.slice(at)];
}
