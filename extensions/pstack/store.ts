import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EpicState } from "./epic.ts";

const EXCLUDE_LINE = ".pi/pstack/";

function gitCommonDir(cwd: string): string | undefined {
	try {
		const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out ? resolve(out) : undefined;
	} catch {
		return undefined;
	}
}

/** The main checkout, even when `cwd` is inside a linked worktree. `undefined` outside git. */
export function mainCheckoutRoot(cwd: string): string | undefined {
	const common = gitCommonDir(cwd);
	return common ? dirname(common) : undefined;
}

/** Keeps `.pi/pstack/` out of `git status` without touching the tracked .gitignore. */
export function ensureExcluded(mainRoot: string): void {
	const common = gitCommonDir(mainRoot);
	if (!common) return;
	const file = join(common, "info", "exclude");
	let existing = "";
	try {
		existing = readFileSync(file, "utf8");
	} catch {
		mkdirSync(dirname(file), { recursive: true });
	}
	if (existing.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE)) return;
	appendFileSync(file, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${EXCLUDE_LINE}\n`);
}

export function epicDir(mainRoot: string, slug: string): string {
	return join(mainRoot, ".pi", "pstack", "epics", slug);
}

export function lessonsFile(mainRoot: string): string {
	return join(mainRoot, ".pi", "pstack", "lessons-learned.md");
}

/** Writes state.json through a temp file in the same directory, then renames it over the old one. */
export function saveEpic(mainRoot: string, state: EpicState): void {
	const dir = epicDir(mainRoot, state.slug);
	mkdirSync(dir, { recursive: true });
	const tmp = join(dir, `state.json.${process.pid}.tmp`);
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
	renameSync(tmp, join(dir, "state.json"));
}

/** The newest (largest createdAt) epic that is not done. Unreadable or corrupt files are skipped. */
export function loadActiveEpic(mainRoot: string): EpicState | undefined {
	const root = join(mainRoot, ".pi", "pstack", "epics");
	let slugs: string[];
	try {
		slugs = readdirSync(root);
	} catch {
		return undefined;
	}
	let best: EpicState | undefined;
	for (const slug of slugs) {
		try {
			const state = JSON.parse(readFileSync(join(root, slug, "state.json"), "utf8")) as EpicState;
			if (typeof state?.createdAt !== "number" || state.phase === "done") continue;
			if (!best || state.createdAt > best.createdAt) best = state;
		} catch {
			// unreadable or corrupt: skip
		}
	}
	return best;
}

/** After a restart no run is alive: clears every running list so the same stage can spawn again. Rounds are untouched. */
export function recoverAfterRestart(state: EpicState): EpicState {
	const next = structuredClone(state);
	next.running = [];
	for (const story of Object.values(next.stories)) story.running = [];
	return next;
}
