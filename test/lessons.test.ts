import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLessons, formatLesson, recentLessons, type LessonEntry } from "../extensions/pstack/lessons.ts";

const entry = (author: string, title: string): LessonEntry => ({
	date: "2026-12-12",
	epic: "#1",
	story: "#2",
	author,
	reviewer: "code-review",
	title,
	evidence: "ev " + title,
});

test("formatLesson writes the heading and fields", () => {
	const text = formatLesson(entry("code-writer", "T1"));
	assert.ok(text.startsWith("## 2026-12-12 · code-writer · T1"));
	assert.ok(text.includes("Epic: #1"));
	assert.ok(text.includes("Story: #2"));
	assert.ok(text.includes("Reviewer: code-review"));
	assert.ok(text.includes("Evidence: ev T1"));
});

test("lessons round-trip by author", () => {
	const file = join(mkdtempSync(join(tmpdir(), "lessons-")), "nested", "lessons-learned.md");
	appendLessons(file, [entry("code-writer", "First"), entry("test-writer", "Other"), entry("code-writer", "Second")]);
	const out = recentLessons(file, "code-writer", 10);
	assert.ok(out.includes("First"));
	assert.ok(out.includes("Second"));
	assert.ok(!out.includes("Other"));
	const last = recentLessons(file, "code-writer", 1);
	assert.ok(last.includes("Second") && !last.includes("First"));
});

test("appending twice keeps earlier sections", () => {
	const file = join(mkdtempSync(join(tmpdir(), "lessons-")), "l.md");
	appendLessons(file, [entry("a", "One")]);
	appendLessons(file, [entry("a", "Two")]);
	const out = recentLessons(file, "a", 10);
	assert.ok(out.includes("One") && out.includes("Two"));
});

test("recentLessons returns empty string for a missing file", () => {
	assert.equal(recentLessons(join(tmpdir(), "nope-" + Date.now(), "x.md"), "a", 3), "");
});
