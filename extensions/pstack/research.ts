// Deep research: which tools its personas get.
import { parseFrontmatter } from "./frontmatter.ts";
import type { SubagentRun } from "./runner.ts";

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
