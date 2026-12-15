// Deep research: which tools its personas get.
import { parseFrontmatter } from "./frontmatter.ts";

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
