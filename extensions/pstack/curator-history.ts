// The curator's edits to the user's role files, saved before each write so the user can list and undo them.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { lineDiff } from "./briefs.ts";
import { withLockFile, writeJsonAtomic } from "./owners.ts";

export const HISTORY_KEEP = 100;

export interface HistoryEntry {
	id: string;
	at: string;
	role: string;
	target: string;
	epic?: string;
	why?: string;
	/** The file before the edit; null when the user had no copy. */
	before: string | null;
	/** The file after the edit; "" when the edit removed the user copy (a role file is never empty). */
	after: string;
	/** The entry this one undid. */
	undoes?: string;
}

export const historyDir = (home: string): string => join(home, ".pi", "agent", "pstack", "curator-history");
const agentsDir = (home: string): string => join(home, ".pi", "agent", "pstack", "agents");

const ID = /^h(\d+)$/;

/** The ids of the entry files in the folder, oldest first. */
function ids(home: string): string[] {
	let names: string[];
	try {
		names = readdirSync(historyDir(home));
	} catch {
		return [];
	}
	return names
		.map((name) => ID.exec(name.replace(/\.json$/, "")) && name.endsWith(".json") ? name.slice(0, -5) : undefined)
		.filter((id): id is string => id !== undefined)
		.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

function readEntry(home: string, id: string): HistoryEntry | undefined {
	if (!ID.test(id)) return undefined;
	try {
		const e = JSON.parse(readFileSync(join(historyDir(home), `${id}.json`), "utf8"));
		const ok = e && typeof e.id === "string" && typeof e.at === "string" && typeof e.role === "string" && typeof e.target === "string" && typeof e.after === "string" && (e.before === null || typeof e.before === "string");
		return ok ? (e as HistoryEntry) : undefined;
	} catch {
		return undefined;
	}
}

/** Saves the entry as the next id, then deletes the oldest past HISTORY_KEEP. Throws when it cannot be saved. */
export function recordEdit(home: string, entry: Omit<HistoryEntry, "id" | "at">, now: Date): HistoryEntry {
	const dir = historyDir(home);
	mkdirSync(dir, { recursive: true });
	return withLockFile(join(dir, "history.lock"), () => {
		const have = ids(home);
		const last = have.at(-1);
		const saved: HistoryEntry = { id: `h${last ? Number(last.slice(1)) + 1 : 1}`, at: now.toISOString(), ...entry };
		writeJsonAtomic(join(dir, `${saved.id}.json`), saved);
		for (const old of [...have, saved.id].slice(0, -HISTORY_KEEP)) {
			try {
				unlinkSync(join(dir, `${old}.json`));
			} catch {
				// already gone
			}
		}
		return saved;
	});
}

/**
 * Removes an entry whose write to the role file then failed, so the history lists only edits that were made. Best effort.
 * It stays when the failed write did change the file: the entry then holds the only copy of the earlier text.
 */
export function takeBackEdit(home: string, entry: HistoryEntry): void {
	let now = entry.before;
	try {
		now = existsSync(entry.target) ? readFileSync(entry.target, "utf8") : null;
	} catch {
		// A folder in the file's place, say: the write never reached it.
	}
	if (now !== entry.before) return;
	try {
		unlinkSync(join(historyDir(home), `${entry.id}.json`));
	} catch {
		// Best effort.
	}
}

/** The kept entries, newest first. A file that cannot be read is skipped. */
export function listHistory(home: string): HistoryEntry[] {
	return ids(home)
		.reverse()
		.map((id) => readEntry(home, id))
		.filter((e): e is HistoryEntry => e !== undefined);
}

/** One line per entry, for /curator-history. */
export function historyLine(e: HistoryEntry): string {
	const bits = [e.id, e.at.replace("T", " ").replace(/\.\d+Z$/, "Z"), e.role];
	if (e.epic) bits.push(`epic ${e.epic}`);
	if (e.undoes) bits.push(`undoes ${e.undoes}`);
	if (e.why) bits.push(e.why);
	return bits.join(" | ");
}

const inside = (dir: string, file: string): boolean => {
	const rel = relative(resolve(dir), resolve(file));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes("/") && !rel.includes("\\") && file.endsWith(".md");
};

/**
 * Puts the file back as it was before the entry's edit, and records that as a new entry (so it can be undone too).
 * `confirm` is asked, with the difference, only when the file is no longer as the edit left it; it returns undefined with no UI.
 */
export async function undoEdit(home: string, id: string, confirm: (diff: string) => Promise<boolean> | undefined, now: Date): Promise<string> {
	const entry = readEntry(home, id);
	if (!entry) return `No curator edit ${id}.`;
	const target = entry.target;
	// A history file may have been edited by hand: write only a role file directly inside the user agents folder.
	if (!inside(agentsDir(home), target)) return `Cannot undo ${id}: ${target} is outside your agents folder.`;
	const current = existsSync(target) ? readFileSync(target, "utf8") : "";
	if (current !== entry.after) {
		const asked = confirm(`--- ${target} (now)\n+++ ${target} (restored)\n${lineDiff(current, entry.before ?? "")}`);
		if (!asked) return `Cannot undo ${id}: ${target} changed since that edit and there is no UI to confirm.`;
		if (!(await asked)) return `Did not undo ${id}: ${target} changed since that edit and you did not confirm.`;
	}
	let recorded: HistoryEntry;
	try {
		recorded = recordEdit(home, { role: entry.role, target, epic: entry.epic, why: `Undo of ${id}`, before: existsSync(target) ? current : null, after: entry.before ?? "", undoes: id }, now);
	} catch (error) {
		return `Cannot undo ${id}: could not record the undo in the history (${error instanceof Error ? error.message : String(error)}), so nothing was changed.`;
	}
	try {
		if (entry.before === null) {
			if (existsSync(target)) unlinkSync(target);
			return `Undid ${id} (recorded as ${recorded.id}): removed ${target}, so the packaged ${entry.role} applies again.`;
		}
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, entry.before);
	} catch (error) {
		takeBackEdit(home, recorded);
		return `Cannot undo ${id}: could not write ${target} (${error instanceof Error ? error.message : String(error)}).`;
	}
	return `Undid ${id} (recorded as ${recorded.id}): restored ${target}.`;
}
