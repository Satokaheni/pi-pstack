// Deep research: which tools its personas get, what a researcher may read, the lookup of a finished report, the notes a prompt carries and the report file.
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseFrontmatter } from "./frontmatter.ts";
import { slugify, type SubagentRun } from "./runner.ts";

/** The tools of pi-web-access. */
export const WEB_TOOLS = ["web_search", "fetch_content", "get_search_content"] as const;
/** The package that has WEB_TOOLS, pinned to the version whose code was checked. The user installs it, never pstack. */
export const WEB_PACKAGE = "npm:pi-web-access@0.48.0";

/** All that an agent file's `tools` list can give, so a changed file never hands out a shell, a write or a subagent. */
const LIMITED_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", ...WEB_TOOLS]);

/** The tools an agent file limits its subagent to; undefined when the file has no `tools`. One that is no [list] gives none. */
export function limitedTools(agentFile: string): string[] | undefined {
	const { tools } = parseFrontmatter(agentFile).data;
	if (tools === undefined) return undefined;
	return Array.isArray(tools) ? tools.filter((name) => LIMITED_TOOLS.has(name)) : [];
}

const RESEARCH_PARTS = [".pi", "pstack", "research"] as const;

/** Where a researcher's process is, for the folders it may read. */
export interface ReadPlaces {
	cwd: string;
	/** The git checkout of cwd; undefined outside git. */
	checkout?: string;
	/** The folder whose .pi/pstack/research has the saved reports: the main checkout, or cwd outside git. */
	main: string;
	/** The pstack package, for its skills and the Pi adapter. */
	pkgDir: string;
	/** The system's temp folder, where pi-web-access keeps the repositories and PDFs it fetched. */
	tmp: string;
	home: string;
	/** Pi's agent folder, under each name it can have: it holds auth.json. */
	agentDirs: readonly string[];
}

const isWithin = (folder: string, file: string): boolean => {
	// On Windows `relative` ignores letter case, and gives an absolute path for another drive.
	const rest = relative(folder, file);
	return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};

/** The real path of `file`, or of its nearest parent that exists with the rest added. Undefined when nobody can tell, as for a link to nowhere. */
function realPlace(file: string): { path: string; missing: boolean } | undefined {
	const rest: string[] = [];
	for (let at = file; ; at = dirname(at)) {
		try {
			return { path: join(realpathSync.native(at), ...rest), missing: rest.length > 0 };
		} catch {
			// Not there, or there and not to be resolved: the next check tells.
		}
		try {
			if (lstatSync(at, { throwIfNoEntry: false }) || dirname(at) === at) return undefined;
		} catch {
			return undefined;
		}
		rest.unshift(basename(at));
	}
}

/** The real folders a researcher may read. */
function readableFolders(at: ReadPlaces): string[] {
	// Only the folder pstack knows is resolved. What is added to it is not, so a link there cannot open another place.
	const under = (base: string, ...parts: string[]): string[] => {
		const real = realPlace(base);
		return real && !real.missing ? [join(real.path, ...parts)] : [];
	};
	const real = (folder: string): string => realPlace(folder)?.path ?? resolve(folder);
	const agentDirs = at.agentDirs.map(real);
	const checkout = at.checkout === undefined ? [] : under(at.checkout);
	return [
		...checkout.filter((folder) => ![real(at.home), ...agentDirs].some((place) => isWithin(folder, place)) && !agentDirs.some((place) => isWithin(place, folder))),
		...under(at.main, ...RESEARCH_PARTS),
		...under(at.pkgDir),
		...under(at.tmp, "pi-github-repos"),
		...under(at.tmp, "pi-web-pdf"),
	];
}

/** Path forms that Pi or pi-web-access turns into another path: `~`, `@`, a file: URL, unusual spaces; on Windows also /c/ for C:\. */
const REWRITTEN = /^(?:~|@|file:)|[\u00A0\u2000-\u200B\u202F\u205F\u3000\uFEFF]/i;
/** On Windows a network path too: only looking it up would already send the user's login to that server. */
const REWRITTEN_ON_WINDOWS = /^(?:\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)|[\\/]{2})/i;

/**
 * True for a name that is not there, but that a tool may then find under another spelling, which could be a link: Pi
 * tries a curly quote, a narrow space before AM or PM and split accents, pi-web-access tries other spaces, and Windows
 * drops a dot at the end and takes a stream's name after a colon.
 */
const otherSpelling = (name: string): boolean =>
	/[ ']/.test(name) || name.normalize("NFD") !== name || (process.platform === "win32" && /:|\.(?:[\\/]|$)/.test(name));

/** Why a researcher may not read `given` (nothing: its cwd), so that a page cannot have it read a secret and send it out; undefined when it may. */
export function readRefusal(given: unknown, at: ReadPlaces): string | undefined {
	const path = given === undefined || given === null || given === "" ? at.cwd : given;
	const refused = `A researcher reads only this checkout, saved research and the pages it fetched. ${path} is outside them.`;
	if (typeof path !== "string") return refused;
	if (path !== at.cwd && (REWRITTEN.test(path) || (process.platform === "win32" && REWRITTEN_ON_WINDOWS.test(path)))) return refused;
	const file = resolve(at.cwd, path);
	const real = realPlace(file);
	if (!real) return refused;
	if (real.missing) {
		// The user's own folders above these are not a page's to name.
		const base = [at.checkout, at.main, at.pkgDir, at.tmp].find((folder) => folder !== undefined && isWithin(folder, file));
		if (otherSpelling(base === undefined ? file : relative(base, file))) return refused;
	}
	return readableFolders(at).some((folder) => isWithin(folder, real.path)) ? undefined : refused;
}

const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

/** The local paths a tool call opens: a file tool's `path`, and what fetch_content takes as a video file on this machine. */
export function localPaths(toolName: string, input: Record<string, unknown>): unknown[] {
	// grep's glob and find's pattern only filter what is under `path`, and neither tool follows links there.
	if (FILE_TOOLS.has(toolName)) return [input.path];
	if (toolName !== "fetch_content") return [];
	return [input.url, input.urls]
		.flat()
		.flatMap((url) => (typeof url === "string" ? [url.trim()] : []))
		.filter((url) => /^(?:\/|\.\.?\/|file:)/i.test(url));
}

/**
 * Makes every git that a process with this environment starts write a repository's links as plain files. pi-web-access
 * returns the README of a repository it cloned without checking for a link, so one could name any file on this machine.
 */
export function cloneLinksAsFiles(env: NodeJS.ProcessEnv): void {
	const count = Number(env.GIT_CONFIG_COUNT) || 0;
	// A /reload loads pstack again in the same process.
	if (env[`GIT_CONFIG_KEY_${count - 1}`] === "core.symlinks") return;
	env[`GIT_CONFIG_KEY_${count}`] = "core.symlinks";
	env[`GIT_CONFIG_VALUE_${count}`] = "false";
	env.GIT_CONFIG_COUNT = String(count + 1);
}

/**
 * The finished run `id` of this conversation, or why its report cannot be used. `origin` is the conversation's id, or
 * undefined inside a subagent, whose runs are all its own and have none.
 */
export function finishedReport(runs: readonly SubagentRun[], id: string, origin: string | undefined): SubagentRun | string {
	const run = runs.find((r) => r.id === id && r.origin === origin);
	if (!run) return `No finished subagent ${id} of this conversation is in memory. After a restart of Pi, start a new one.`;
	if (run.status === "running") return `Subagent ${id} is still running.`;
	if (run.status !== "done") return `Subagent ${id} is ${run.status}, so it has no finished report.`;
	if (run.cutShort) return `The report of ${id} was cut off at the model's output limit. Ask it for a shorter one with followUp.`;
	if (!run.output.trim()) return `Subagent ${id} gave no report.`;
	return run;
}

/** The prompt with each run's whole report after it, so the model never has to copy a report. */
export function withNotes(prompt: string, notes: readonly SubagentRun[]): string {
	// The label is model-written text inside an attribute: it must not close the tag or the attribute.
	const topic = (label: string) => label.replace(/["<>\r\n]/g, " ");
	// A report may quote a web page: nothing in it may close its own tag.
	const closeSafe = (output: string) => output.replace(/<\/notes/gi, "< /notes");
	return prompt + notes.map((run) => `\n\n<notes from="${run.id}" topic="${topic(run.label)}">\n${closeSafe(run.output)}\n</notes>`).join("");
}

/**
 * What the coordinator does with a finished researcher's notes or a writer's report, said where it reads them: a model
 * may have lost sight of the skill's steps by then, and answer without a saved report. `answer`: the run answered a
 * follow-up, and a researcher's goes to the user. Undefined for any other run, and for one that cannot be used.
 */
export function nextStep(run: SubagentRun, answer: boolean): string | undefined {
	if (typeof finishedReport([run], run.id, run.origin) === "string") return undefined;
	if (run.agent === "researcher" && !answer) {
		return `pstack: these are notes, not the answer. When every researcher has finished and no gap is left, call task with subagent_type "report-writer", the question in prompt, and notesFrom naming every finished researcher, such as ["${run.id}"]. Answer the user only after save_report has saved the report.`;
	}
	if (run.agent === "report-writer") {
		return `pstack: the report is not saved yet. Call save_report with run "${run.id}" and a title, then tell the user the answer and the file's path.`;
	}
	return undefined;
}

/** Windows paths differ in letter case between the same folder's spellings. */
const samePlace = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Throws when a folder on the way to `folder`, its parts under the root, exists and is not where it should be under the real root. */
function assertInRoot(root: string, realRoot: string, folder: string, folderParts: readonly string[]): void {
	for (let i = 1; i <= folderParts.length; i++) {
		const parts = folderParts.slice(0, i);
		const here = join(root, ...parts);
		try {
			lstatSync(here);
		} catch {
			return;
		}
		let real: string | undefined;
		try {
			real = realpathSync.native(here);
		} catch {
			// A link to nowhere is still a link.
		}
		if (real === undefined || !samePlace(real, join(realRoot, ...parts))) throw new Error(`${folder} is a link to another place, so nothing was saved.`);
	}
}

/** Makes the folder with these parts under the root, and returns it. Throws rather than follow a link out of the root. */
function folderUnder(root: string, parts: readonly string[]): string {
	const folder = join(root, ...parts);
	const realRoot = realpathSync.native(root);
	// Before anything is created through a link, and again after, in case another process made the link meanwhile.
	assertInRoot(root, realRoot, folder, parts);
	mkdirSync(folder, { recursive: true });
	assertInRoot(root, realRoot, folder, parts);
	return folder;
}

/**
 * Writes a run's whole report, for an agent that was shown only its start; returns the path. Never over a file: an
 * earlier message may have named it. A subagent has no root to keep files in: its helpers' reports go to a new temp folder.
 */
export function keepReport(root: string | undefined, id: string, report: string): string {
	const folder = root === undefined ? mkdtempSync(join(tmpdir(), "pstack-report-")) : folderUnder(root, [".pi", "pstack", "reports"]);
	for (let n = 1; ; n++) {
		const file = join(folder, n === 1 ? `${id}.md` : `${id}-${n}.md`);
		try {
			writeFileSync(file, report, { flag: "wx" });
			return file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/** Writes the report under `root`/.pi/pstack/research as `<UTC date>-<slug>.md`, never over a file; returns the path. */
export function saveReport(root: string, title: string, report: string, now: number): string {
	const folder = folderUnder(root, RESEARCH_PARTS);
	const slug = /[a-z0-9]/.test(title.toLowerCase()) ? slugify(title).replace(/-+$/, "") : "report";
	const stem = `${new Date(now).toISOString().slice(0, 10)}-${slug}`;
	for (let n = 1; ; n++) {
		const file = join(folder, n === 1 ? `${stem}.md` : `${stem}-${n}.md`);
		// `wx` follows a dangling link on Windows, so any entry that is there, a link too, is a taken name.
		if (lstatSync(file, { throwIfNoEntry: false })) continue;
		try {
			writeFileSync(file, `${report}\n`, { flag: "wx" });
			return file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}
