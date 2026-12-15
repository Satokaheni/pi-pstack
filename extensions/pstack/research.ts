// Deep research: which tools its personas get, the lookup of a finished report, the notes a prompt carries and the report file.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "./frontmatter.ts";
import { slugify, type SubagentRun } from "./runner.ts";

/** The tools of pi-web-access. */
export const WEB_TOOLS = ["web_search", "fetch_content", "get_search_content"] as const;
/** The package that has WEB_TOOLS, pinned to the version whose code was checked. The user installs it, never pstack. */
export const WEB_PACKAGE = "npm:pi-web-access@0.48.0";

/** All that an agent file's `tools` list can give, so a changed file never hands out a shell, a write or a subagent. */
const LIMITED_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", ...WEB_TOOLS]);

/** The tools an agent file limits its subagent to; undefined when the file has no `tools` list. */
export function limitedTools(agentFile: string): string[] | undefined {
	const { tools } = parseFrontmatter(agentFile).data;
	return Array.isArray(tools) ? tools.filter((name) => LIMITED_TOOLS.has(name)) : undefined;
}

/** The finished run `id` of this conversation, or why its report cannot be used. */
export function finishedReport(runs: readonly SubagentRun[], id: string, origin: string): SubagentRun | string {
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

const RESEARCH_PARTS = [".pi", "pstack", "research"] as const;

/** Windows paths differ in letter case between the same folder's spellings. */
const samePlace = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Throws when a folder on the way to the research folder exists and is not where it should be under the real root. */
function assertInRoot(root: string, realRoot: string, folder: string): void {
	for (let i = 1; i <= RESEARCH_PARTS.length; i++) {
		const parts = RESEARCH_PARTS.slice(0, i);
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

/** Writes the report under `root`/.pi/pstack/research as `<UTC date>-<slug>.md`, never over a file; returns the path. */
export function saveReport(root: string, title: string, report: string, now: number): string {
	const folder = join(root, ...RESEARCH_PARTS);
	const realRoot = realpathSync.native(root);
	// Before anything is created through a link, and again after, in case another process made the link meanwhile.
	assertInRoot(root, realRoot, folder);
	mkdirSync(folder, { recursive: true });
	assertInRoot(root, realRoot, folder);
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
