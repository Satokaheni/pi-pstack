// Working notes: what the notes tool saves, and how they come back once the old conversation is cut.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { changeNotes, MAX_NOTES, NO_NOTES, NOTES_ENTRY, type Notes, notesOf, notesText, withNotesAfterCut } from "../extensions/pstack/notes.ts";
import { dirs, freshDirs, removeDirs, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

/** The notes after these changes, each of which must be taken. */
const noted = (...changes: Parameters<typeof changeNotes>[1][]): Notes =>
	changes.reduce<Notes>((notes, change) => {
		const made = changeNotes(notes, change);
		assert.ok("notes" in made, "refused" in made ? made.refused : "");
		return made.notes;
	}, NO_NOTES);

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

/** A session on Pi's own session manager, in memory. */
function session() {
	const manager = SessionManager.inMemory(dirs.repo);
	const save = (...changes: Parameters<typeof noted>) => manager.appendCustomEntry(NOTES_ENTRY, noted(...changes));
	const cut = (summary: string) => manager.appendCompaction(summary, manager.appendMessage(user("the kept message")), 1000);
	const messages = () => manager.buildSessionContext().messages;
	const added = (messages_ = messages(), canNote = true) => withNotesAfterCut(messages_, manager.getBranch(), canNote);
	return { manager, save, cut, messages, added };
}

const contentOf = (message: unknown) => (message as { content: string }).content;

// ---- what the tool saves ----

test("notes hold the goal, decisions with their reason and open questions, each with an id", () => {
	const notes = noted({ goal: "Ship the importer", decisions: [{ what: "Use SQLite", why: "no server to run" }], questions: ["Keep the old file?"] });
	assert.equal(notesText(notes), "Goal: Ship the importer\nDecisions:\n- d1: Use SQLite. Why: no server to run\nOpen questions:\n- q2: Keep the old file?");
});

test("a note adds to the earlier ones, a new goal replaces the old, and a dropped id is never used again", () => {
	const notes = noted({ goal: "A", questions: ["One?"] }, { goal: "B", drop: ["q1"], decisions: [{ what: "Yes", why: "it is cheap" }] }, { questions: ["Two?"] });
	assert.equal(notesText(notes), "Goal: B\nDecisions:\n- d2: Yes. Why: it is cheap\nOpen questions:\n- q3: Two?");
});

test("the answer names what was saved, without repeating it", () => {
	const made = changeNotes(noted({ questions: ["One?"] }), { goal: "G", drop: ["q1"], decisions: [{ what: "Yes", why: "cheap" }] });
	assert.equal("said" in made && made.said, "Noted the goal and d2. Dropped q1.");
});

test("a change that drops an unknown id, has no reason or is too long saves nothing and says why", () => {
	const notes = noted({ decisions: [{ what: "Yes", why: "cheap" }] });
	const refused = (change: Parameters<typeof changeNotes>[1]) => {
		const made = changeNotes(notes, change);
		assert.ok("refused" in made);
		return made.refused;
	};
	assert.match(refused({ drop: ["d9"], goal: "G" }), /^Nothing is saved: there is no note d9\. The notes are d1\./);
	assert.match(refused({ decisions: [{ what: "No", why: " " }] }), /^Nothing is saved: .*"No".*why/);
	assert.match(refused({ questions: ["x".repeat(MAX_NOTES)] }), /^Nothing is saved: .*\d+ characters.*8000/);
});

test("a note is one line, and an empty one is left out", () => {
	assert.equal(notesText(noted({ goal: " a\n\n b ", questions: ["", "  "] })), "Goal: a b");
});

// ---- after a cut ----

test("before any cut the request is left alone", () => {
	const s = session();
	s.manager.appendMessage(user("hi"));
	s.save({ goal: "G" });
	assert.equal(s.added(), undefined);
});

test("after a cut the notes come right before the summary", () => {
	const s = session();
	s.save({ goal: "Ship it" });
	s.cut("what happened");
	const before = s.messages();
	const after = s.added();
	assert.ok(after);
	assert.deepEqual(after.map((m) => m.role), ["custom", "compactionSummary", "user"]);
	assert.deepEqual(after.slice(1), before, "pi-tuck ends the run when the saved conversation is not in one piece");
	assert.match(contentOf(after[0]), /Goal: Ship it$/);
	assert.match(contentOf(after[0]), /not a new message from the user/);
	assert.equal((after[0] as { display: boolean }).display, false);
});

test("notes made after a cut do not change what was put back, until the next cut", () => {
	const s = session();
	s.save({ goal: "First" });
	s.cut("one");
	const first = s.added();
	s.save({ goal: "Second" });
	s.manager.appendMessage(user("go on"));
	assert.deepEqual(s.added()?.slice(0, 3), first, "a provider's prompt cache stays good");
	s.cut("two");
	assert.match(contentOf(s.added()?.[0]), /Goal: Second$/);
});

test("a cut the session file does not have yet gets the notes as they are now", () => {
	const s = session();
	s.save({ goal: "First" });
	s.cut("one");
	s.save({ goal: "Second" });
	const pending = [{ role: "compactionSummary" as const, summary: "two", tokensBefore: 1, timestamp: 5 }, user("go on")];
	assert.match(contentOf(s.added(pending)?.[0]), /Goal: Second$/);
});

test("with no notes at the cut the model is asked to make them, only where it can", () => {
	const s = session();
	s.cut("one");
	assert.match(contentOf(s.added()?.[0]), /You had saved no working notes.*call notes/s);
	assert.equal(s.added(undefined, false), undefined);
});

test("a system message before the summary stays first", () => {
	const s = session();
	s.save({ goal: "G" });
	s.cut("one");
	const system = { role: "system", content: "prompt", timestamp: 1 } as never;
	assert.deepEqual(s.added([system, ...s.messages()])?.map((m) => m.role), ["system", "custom", "compactionSummary", "user"]);
});

test("notes follow the branch of the session", () => {
	const s = session();
	const start = s.manager.appendMessage(user("hi"));
	s.save({ goal: "Left" });
	s.manager.branch(start);
	assert.deepEqual(notesOf(s.manager.getBranch()), NO_NOTES);
	s.save({ goal: "Right" });
	assert.equal(notesOf(s.manager.getBranch()).goal, "Right");
});

// ---- in the extension ----

/** The extension on a real in-memory session. */
async function live(env: Record<string, string> = {}) {
	Object.assign(process.env, env);
	try {
		const s = session();
		const w = setup();
		(w.ctx as { sessionManager: unknown }).sessionManager = s.manager;
		w.api.appendEntry = (type: string, data: unknown) => void s.manager.appendCustomEntry(type, data);
		await w.start();
		const request = async () => {
			const result = (await w.emit("context_with_system", { type: "context_with_system", messages: s.messages() }, w.ctx)) as { messages: unknown[] } | undefined;
			return result?.messages.map((m) => (m as { role: string; content: string }).role === "custom" && contentOf(m)).find(Boolean) as string | undefined;
		};
		return { ...s, ...w, saved: s.manager, request };
	} finally {
		for (const name of Object.keys(env)) delete process.env[name];
	}
}

test("what the notes tool saves comes back after a cut, and /notes shows it", async () => {
	const w = await live();
	assert.equal(await w.tool("notes", { goal: "Ship it" }), "Noted the goal.");
	assert.equal(await w.tool("notes", { questions: ["When?"] }), "Noted q1.");
	assert.equal(await w.request(), undefined);
	w.cut("one");
	assert.match((await w.request()) ?? "", /Goal: Ship it\nOpen questions:\n- q1: When\?$/);
	assert.equal(await w.tool("notes", {}), "Goal: Ship it\nOpen questions:\n- q1: When?");
	await w.command("notes", "");
	assert.equal(w.calls.notes.at(-1), "Goal: Ship it\nOpen questions:\n- q1: When?");
});

test("a refused change leaves the notes as they were", async () => {
	const w = await live();
	await w.tool("notes", { goal: "Ship it" });
	assert.match(await w.tool("notes", { goal: "Other", drop: ["d9"] }), /^Nothing is saved/);
	assert.equal(await w.tool("notes", {}), "Goal: Ship it");
});

test("the notes tool adds to the notes of the branch the session is on", async () => {
	const w = await live();
	const start = w.saved.appendMessage(user("hi"));
	await w.tool("notes", { goal: "Left", questions: ["Old?"] });
	w.saved.branch(start);
	await w.tool("notes", { questions: ["New?"] });
	assert.equal(await w.tool("notes", {}), "Open questions:\n- q1: New?");
});

test("/notes says when there are none", async () => {
	const w = await live();
	await w.command("notes", "");
	assert.match(w.calls.notes.at(-1) ?? "", /^No working notes yet/);
});

test("a researcher, which has no notes tool, is not asked for notes", async () => {
	const w = await live({ PSTACK_SUBAGENT_ID: "a1", PSTACK_SUBAGENT_LABEL: "l", PSTACK_DEPTH: "1", PSTACK_HELPER_TYPE: "researcher" });
	w.cut("one");
	assert.equal(await w.request(), undefined);
});

test("a session is told of the project's glossary and decision records only when it has them", async () => {
	const prompt = async (folder = dirs.repo) => {
		const event = { systemPromptOptions: { sections: {} as Record<string, string>, selectedTools: [] } };
		const w = setup();
		w.ctx.cwd = folder;
		await w.start();
		await w.emit("before_agent_start", event, w.ctx);
		return event.systemPromptOptions.sections.pstack;
	};
	assert.doesNotMatch(await prompt(), /GLOSSARY|docs\/adr/);
	writeFileSync(join(dirs.repo, "GLOSSARY.md"), "# Shop\n");
	assert.match(await prompt(), /GLOSSARY\.md/);
	assert.doesNotMatch(await prompt(), /docs\/adr/);
	mkdirSync(join(dirs.repo, "docs", "adr"), { recursive: true });
	writeFileSync(join(dirs.repo, "GLOSSARY-MAP.md"), "# Map\n");
	const all = await prompt(join(dirs.repo, "docs"));
	assert.match(all, /GLOSSARY-MAP\.md/);
	assert.match(all, /docs\/adr/);
});
