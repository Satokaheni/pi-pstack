import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { HISTORY_KEEP, historyDir, listHistory, recordEdit, takeBackEdit, undoEdit } from "../extensions/pstack/curator-history.ts";
import { Effects, type EffectHost, type OrchestratorDeps } from "../extensions/pstack/effects.ts";
import { Value } from "typebox/value";
import { CuratorResultSchema } from "../extensions/pstack/results.ts";
import { ALL_MODELS, dirs, freshDirs, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-15T10:00:00.000Z");

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pstack-history-"));
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const agentsDir = () => join(home, ".pi", "agent", "pstack", "agents");
const userFile = (name = "code-writer") => join(agentsDir(), `${name}.md`);
const packagedFile = (name = "code-writer") => join(pkgDir, "agents", `${name}.md`);

function effects(epic: { slug: string } | undefined = { slug: "my-epic" }): Effects {
	const host = { epic: () => epic } as unknown as EffectHost;
	const deps = { home, now: () => NOW.getTime() } as unknown as OrchestratorDeps;
	return new Effects(host, deps, pkgDir);
}

const write = (fx: Effects, content: string, meta: { role: string; epic?: string; why?: string } = { role: "code-writer", epic: "my-epic", why: "Stop it guessing" }) =>
	(fx as unknown as { writeRole(t: string, p: string, c: string, m: typeof meta): string }).writeRole(userFile(meta.role), packagedFile(meta.role), content, meta);

test("writeRole records an entry with the file before and after, the epic and the why", () => {
	mkdirSync(agentsDir(), { recursive: true });
	writeFileSync(userFile(), "old content");
	const line = write(effects(), "new content");
	assert.match(line, /Applied the curator's edit to /);
	assert.equal(readFileSync(userFile(), "utf8"), "new content");
	const [entry] = listHistory(home);
	assert.equal(entry.id, "h1");
	assert.equal(entry.role, "code-writer");
	assert.equal(entry.epic, "my-epic");
	assert.equal(entry.why, "Stop it guessing");
	assert.equal(entry.before, "old content");
	assert.equal(entry.after, "new content");
	assert.equal(entry.target, userFile());
	assert.equal(entry.at, NOW.toISOString());
});

test("a failed history write stops the role write and says why", () => {
	mkdirSync(join(home, ".pi", "agent", "pstack"), { recursive: true });
	writeFileSync(historyDir(home), "a file where the folder should be");
	const line = write(effects(), "new content");
	assert.match(line, /not applied/);
	assert.match(line, /history/);
	assert.ok(!existsSync(userFile()));
});

test("an edit to a role the user had no copy of records before: null, and undo removes the user copy", async () => {
	write(effects(), "first edit");
	const [entry] = listHistory(home);
	assert.equal(entry.before, null);
	const line = await undoEdit(home, entry.id, () => undefined, NOW);
	assert.match(line, /h1/);
	assert.ok(!existsSync(userFile()));
	assert.ok(existsSync(packagedFile()), "the package copy is untouched");
});

test("undo restores the file and records an entry with undoes set, which can itself be undone", async () => {
	mkdirSync(agentsDir(), { recursive: true });
	writeFileSync(userFile(), "old content");
	write(effects(), "new content");
	await undoEdit(home, "h1", () => undefined, NOW);
	assert.equal(readFileSync(userFile(), "utf8"), "old content");
	const [undo] = listHistory(home);
	assert.equal(undo.id, "h2");
	assert.equal(undo.undoes, "h1");
	assert.equal(undo.before, "new content");
	assert.equal(undo.after, "old content");
	await undoEdit(home, "h2", () => undefined, NOW);
	assert.equal(readFileSync(userFile(), "utf8"), "new content");
	assert.equal(listHistory(home)[0].undoes, "h2");
	// Undoing an undo that removed the file brings it back.
	rmSync(userFile());
	write(effects(), "again");
	await undoEdit(home, "h4", () => undefined, NOW);
	assert.ok(!existsSync(userFile()));
	await undoEdit(home, "h5", () => undefined, NOW);
	assert.equal(readFileSync(userFile(), "utf8"), "again");
});

test("undo when the file changed since the edit asks with the difference; no answer means nothing is written", async () => {
	mkdirSync(agentsDir(), { recursive: true });
	writeFileSync(userFile(), "line one\nline two");
	write(effects(), "line one\nline edited");
	writeFileSync(userFile(), "line one\nline by hand");
	const seen: string[] = [];
	const refused = await undoEdit(home, "h1", async (diff) => (seen.push(diff), false), NOW);
	assert.equal(readFileSync(userFile(), "utf8"), "line one\nline by hand");
	assert.equal(listHistory(home).length, 1);
	assert.match(refused, /not undone|Did not undo/);
	assert.equal(seen.length, 1);
	assert.match(seen[0], /- line by hand/);
	assert.match(seen[0], /\+ line two/);
	const done = await undoEdit(home, "h1", async () => true, NOW);
	assert.match(done, /Undid h1/);
	assert.equal(readFileSync(userFile(), "utf8"), "line one\nline two");
});

test("undo with no UI and a changed file refuses", async () => {
	write(effects(), "edited");
	writeFileSync(userFile(), "by hand");
	const line = await undoEdit(home, "h1", () => undefined, NOW);
	assert.equal(line, `Cannot undo h1: ${userFile()} changed since that edit and there is no UI to confirm.`);
	assert.equal(readFileSync(userFile(), "utf8"), "by hand");
});

test("an edit that cannot be written is not left in the history, and says why", () => {
	mkdirSync(join(agentsDir(), ".."), { recursive: true });
	writeFileSync(agentsDir(), "a file where the folder should be");
	const line = write(effects(), "new content");
	assert.ok(line.startsWith(`The curator's edit to code-writer was not applied: could not write ${userFile()} (`), line);
	assert.match(line, /EEXIST|ENOTDIR/);
	assert.deepEqual(listHistory(home), []);
});

test("an edit that fails after the packaged copy was made leaves no user copy behind", () => {
	const fx = effects();
	// The write itself fails: its content is not text.
	const line = write(fx, undefined as never);
	assert.match(line, /was not applied: could not write /);
	assert.ok(!existsSync(userFile()), "the packaged role still applies");
	assert.deepEqual(listHistory(home), []);
});

test("an undo that cannot write or remove the file says why and records nothing", async () => {
	mkdirSync(agentsDir(), { recursive: true });
	writeFileSync(userFile(), "old content");
	write(effects(), "new content");
	// Restoring: the agents folder is gone, with a file in its place.
	rmSync(agentsDir(), { recursive: true });
	writeFileSync(agentsDir(), "a file where the folder should be");
	const restored = await undoEdit(home, "h1", async () => true, NOW);
	assert.ok(restored.startsWith(`Cannot undo h1: could not write ${userFile()} (`) && restored.endsWith(")."), restored);
	assert.deepEqual(listHistory(home).map((e) => e.id), ["h1"]);
	// Removing: the user copy became a folder while the user was asked.
	rmSync(agentsDir());
	write(effects(), "first edit", { role: "code-reviewer" });
	writeFileSync(userFile("code-reviewer"), "by hand");
	const removed = await undoEdit(
		home,
		"h2",
		async () => {
			rmSync(userFile("code-reviewer"));
			mkdirSync(userFile("code-reviewer"));
			return true;
		},
		NOW,
	);
	assert.ok(removed.startsWith(`Cannot undo h2: could not write ${userFile("code-reviewer")} (`), removed);
	assert.deepEqual(listHistory(home).map((e) => e.id), ["h2", "h1"]);
});

test("a history entry is kept when its failed write changed the file: it has the only copy of the earlier text", () => {
	mkdirSync(agentsDir(), { recursive: true });
	writeFileSync(userFile(), "old content");
	const entry = recordEdit(home, { role: "code-writer", target: userFile(), before: "old content", after: "new content" }, NOW);
	writeFileSync(userFile(), "new con");
	takeBackEdit(home, entry);
	assert.deepEqual(listHistory(home).map((e) => e.before), ["old content"]);
	writeFileSync(userFile(), "old content");
	takeBackEdit(home, entry);
	assert.deepEqual(listHistory(home), []);
});

test("undo of an unknown id", async () => {
	assert.equal(await undoEdit(home, "h9", () => undefined, NOW), "No curator edit h9.");
	assert.equal(await undoEdit(home, "../../x", () => undefined, NOW), "No curator edit ../../x.");
});

test("undo refuses a history entry whose target is outside the agents folder", async () => {
	const outside = join(home, "outside.md");
	writeFileSync(outside, "keep me");
	const dir = historyDir(home);
	mkdirSync(dir, { recursive: true });
	for (const [id, target, before] of [["h1", outside, null], ["h2", join(agentsDir(), "..", "..", "outside.md"), "x"], ["h3", join(agentsDir(), "notes.txt"), "x"]] as const) {
		writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, at: NOW.toISOString(), role: "r", target, before, after: "keep me" }));
		assert.equal(await undoEdit(home, id, async () => true, NOW), `Cannot undo ${id}: ${target} is outside your agents folder.`);
	}
	assert.equal(readFileSync(outside, "utf8"), "keep me");
});

test("history keeps the newest 100 entries", () => {
	for (let i = 1; i <= HISTORY_KEEP + 5; i++) recordEdit(home, { role: "r", target: userFile(), before: null, after: `v${i}` }, NOW);
	const all = listHistory(home);
	assert.equal(all.length, HISTORY_KEEP);
	assert.equal(all[0].id, `h${HISTORY_KEEP + 5}`);
	assert.equal(all.at(-1)?.id, "h6");
	assert.equal(readdirSync(historyDir(home)).filter((f) => f.endsWith(".json")).length, HISTORY_KEEP);
	assert.equal(recordEdit(home, { role: "r", target: userFile(), before: null, after: "x" }, NOW).id, `h${HISTORY_KEEP + 6}`);
});

test("listHistory skips unreadable files and newest comes first", () => {
	recordEdit(home, { role: "a", target: userFile("a"), before: null, after: "1" }, NOW);
	recordEdit(home, { role: "b", target: userFile("b"), before: null, after: "2" }, NOW);
	writeFileSync(join(historyDir(home), "h7.json"), "{not json");
	assert.deepEqual(listHistory(home).map((e) => e.id), ["h2", "h1"]);
	assert.deepEqual(listHistory(join(home, "nowhere")), []);
});

test("curator output without why still parses", () => {
	assert.equal(Value.Check(CuratorResultSchema, { edits: [{ role: "a", content: "b" }] }), true);
	assert.equal(Value.Check(CuratorResultSchema, { edits: [{ role: "a", content: "b", why: "c" }] }), true);
	assert.equal(Value.Check(CuratorResultSchema, { edits: [{ role: "a", content: "b", why: 3 }] }), false);
});

// ---- a held edit keeps its why and epic through the user's Apply ----

const OK = { code: 0, output: "ok", timedOut: false };

beforeEach(freshDirs);
after(removeDirs);

test("a held edit applied later keeps its why and epic in the history", async () => {
		const t = setup(ALL_MODELS, OK, { model: "anthropic/claude-opus-5", ui: { select: async () => "Apply" } });
		saveSmall({ stage: "done", prUrl: "https://github.com/o/r/pull/9" }, { phase: "curate" });
		await t.start();
		await t.command("auto", "on");
		assert.match(await t.tool("task", { role: "curator", description: "curate", prompt: "p" }), /Started/);
		const cheaper = readFileSync(join(pkgDir, "agents", "code-reviewer.md"), "utf8").replace("model: openai/gpt-5.4-mini", "model: anthropic/claude-haiku-4-5").replace("readonly: true", "readonly: false");
		const message = t.nextMessage();
		t.manager.finish(`a${t.manager.started.length}`, { edits: [{ role: "code-reviewer", content: cheaper, why: "Reviews were too slow" }] });
		await message;
		assert.equal(listHistory(dirs.home).length, 0, "held, so nothing recorded yet");
		const duckStarted = await t.tool("task", { role: "rubber-duck", description: "duck", prompt: "Decision: apply. Recommendation: Apply." });
		const id = /rubber duck (a\d+)/.exec(duckStarted)?.[1];
		assert.ok(id, duckStarted);
		const done = t.nextMessage();
		t.manager.finish(id, { verdict: "agree", concerns: [], missedOptions: [] });
		await done;
		const question = { question: "Apply the curator's edit to code-reviewer?", recommendation: "Apply", options: ["Apply", "Skip"] };
		assert.match(await t.tool("ask_user", { questions: [question], duck_run: id }), /Applied the curator's edit/);
		const [entry] = listHistory(dirs.home);
		assert.equal(entry.role, "code-reviewer");
		assert.equal(entry.why, "Reviews were too slow");
		assert.ok(entry.epic, "the epic is recorded");
		assert.equal(entry.after, cheaper);
		assert.equal(entry.before, null);
	});
