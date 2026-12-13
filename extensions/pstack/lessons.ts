import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface LessonEntry {
	date: string;
	epic: string;
	story?: string;
	author: string;
	reviewer: string;
	title: string;
	evidence: string;
}

export function formatLesson(e: LessonEntry): string {
	return [
		`## ${e.date} · ${e.author} · ${e.title}`,
		`Epic: ${e.epic}`,
		`Story: ${e.story ?? "none"}`,
		`Reviewer: ${e.reviewer}`,
		`Evidence: ${e.evidence}`,
		"",
	].join("\n");
}

export function appendLessons(file: string, entries: LessonEntry[]): void {
	if (entries.length === 0) return;
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, entries.map((e) => `${formatLesson(e)}\n`).join(""), "utf8");
}

export function recentLessons(file: string, author: string, n: number): string {
	if (!existsSync(file) || n <= 0) return "";
	const sections = readFileSync(file, "utf8")
		.split(/^(?=## )/m)
		.filter((s) => s.startsWith("## "));
	const mine = sections.filter((s) => s.split("\n", 1)[0].split(" · ")[1] === author);
	return mine
		.slice(-n)
		.map((s) => s.trimEnd())
		.join("\n\n");
}
