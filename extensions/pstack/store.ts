import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { skipGatedProof, type EpicState } from "./epic.ts";
import { gatePlan } from "./results.ts";
import { DEFAULT_STEPS } from "./steps.ts";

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

/** The checkout `cwd` is in: a linked worktree's own folder, or the main checkout. `undefined` outside git. */
export function checkoutRoot(cwd: string): string | undefined {
	try {
		const out = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		return out ? resolve(out) : undefined;
	} catch {
		return undefined;
	}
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

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn`, retrying a few times on Windows-style transient file errors (another process has the file open). */
function withRetry<T>(fn: () => T): T {
	for (let attempt = 0; ; attempt++) {
		try {
			return fn();
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (attempt >= 4 || code === undefined || !TRANSIENT.has(code)) throw err;
			sleepSync(25);
		}
	}
}

/** Writes state.json through a temp file in the same directory, then renames it over the old one. */
export function saveEpic(mainRoot: string, state: EpicState): void {
	const dir = epicDir(mainRoot, state.slug);
	mkdirSync(dir, { recursive: true });
	const tmp = join(dir, `state.json.${process.pid}.tmp`);
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
	try {
		withRetry(() => renameSync(tmp, join(dir, "state.json")));
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

/**
 * The newest (largest createdAt) epic that is not done. `skipped` lists slugs whose state.json
 * could not be read or parsed, or lacks the fields recovery needs. An epic file without `steps` loads with the default steps.
 */
export function loadActiveEpic(mainRoot: string): { epic: EpicState | undefined; skipped: string[] } {
	const root = join(mainRoot, ".pi", "pstack", "epics");
	let slugs: string[];
	try {
		slugs = readdirSync(root);
	} catch {
		return { epic: undefined, skipped: [] };
	}
	let epic: EpicState | undefined;
	const skipped: string[] = [];
	for (const slug of slugs) {
		try {
			const state = JSON.parse(withRetry(() => readFileSync(join(root, slug, "state.json"), "utf8"))) as EpicState;
			if (
				typeof state?.createdAt !== "number" ||
				typeof state.stories !== "object" || state.stories === null ||
				!Array.isArray(state.running)
			) {
				skipped.push(slug);
				continue;
			}
			if (state.phase === "done") continue;
			// An epic saved before epics kept their own steps ran the default workflow.
			state.steps ??= structuredClone(DEFAULT_STEPS);
			// An epic saved before isolation ran its agents on the host.
			state.isolation ??= "plain";
			// A plan stored before the proof gate must not reach a prover in a container epic.
			for (const [id, story] of Object.entries(state.stories)) {
				if (!story.plan) continue;
				const gated = gatePlan(story.plan, state.isolation);
				if (gated === story.plan) continue;
				story.plan = gated;
				// A story already at its proof step must not get a prover: it moves on, and a resume redoes the check or PR it reaches.
				skipGatedProof(state, id);
			}
			if (!epic || state.createdAt > epic.createdAt) epic = state;
		} catch {
			skipped.push(slug);
		}
	}
	return { epic, skipped };
}

/** After a restart no run is alive: clears every running list so the same stage can spawn again. Rounds are untouched. */
export function recoverAfterRestart(state: EpicState): EpicState {
	const next = structuredClone(state);
	next.running = [];
	for (const story of Object.values(next.stories)) story.running = [];
	return next;
}
