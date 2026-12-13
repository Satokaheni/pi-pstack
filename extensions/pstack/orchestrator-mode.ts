import { homedir } from "node:os";
import { resolve } from "node:path";

/** The tools a session in orchestrator mode (or a read-only helper) keeps. bash keeps the write guard. */
export const ORCHESTRATOR_TOOLS = ["read", "grep", "find", "ls", "bash", "task", "task_control", "epic", "todo", "ask_user"] as const;

/** True when a restricted session may not run this tool call: a tool outside `allowed`, or bash that writes. */
export function toolBlocked(toolName: string, command: string | undefined, allowed: ReadonlySet<string>): boolean {
	if (!allowed.has(toolName)) return true;
	return toolName === "bash" && isWriteCommand(command ?? "");
}

const SIMPLE_WRITERS = new Set(["tee", "rm", "rmdir", "mv", "cp", "mkdir", "touch", "chmod", "chown", "ln", "npx", "bunx"]);
const GIT_WRITES = new Set([
	"add", "commit", "checkout", "switch", "reset", "restore", "apply", "stash", "merge", "rebase", "push", "cherry-pick", "am", "rm", "clean", "pull", "mv", "revert",
	"worktree", "update-ref", "symbolic-ref",
]);
/** git branch and tag: these options change refs. Without one, a name (and no listing option) creates a ref. */
const REF_WRITE_OPTIONS = /^(-[dDmMcCfu]+|--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|annotate|sign|local-user|message|file|create-reflog)(=.*)?|-[asmF]|-[mF].+)$/;
const REF_LIST_OPTIONS = /^(-[lravn]+|-vv|--(list|all|remotes|verbose|show-current|contains|no-contains|merged|no-merged|points-at|sort|format|column|no-column|color|no-color|verify|ignore-case|abbrev)(=.*)?)$/;
const REF_LIST_VALUE_OPTIONS = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "-n"]);
/** git config options and subcommands that change config, and those that read it. */
const CONFIG_WRITES = /^(--(add|unset|unset-all|replace-all|rename-section|remove-section|edit)|-e|set|unset|rename-section|remove-section|edit)$/;
const CONFIG_READS = /^(--(get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list)|-l|get|list)$/;
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment"]);
/** An interpreter one-liner that may change files. */
const SCRIPT_WRITES =
	/write|append|copy|unlink|rename|mkdir|makedirs|rmdir|\brm(Sync)?\b|remove|truncate|symlink|chmod|chown|shutil|\bopen\([^)]*,\s*(mode\s*=\s*)?['"][^'"]*[wax+]/i;

/** True when `git branch` or `git tag` with these args changes refs. */
function refWrites(args: string[]): boolean {
	let listing = false;
	let named = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (REF_LIST_OPTIONS.test(a)) {
			listing = true;
			if (REF_LIST_VALUE_OPTIONS.has(a)) i++;
		} else if (REF_WRITE_OPTIONS.test(a)) return true;
		else if (!a.startsWith("-")) named = true;
	}
	return named && !listing;
}

/** True when `git config` with these args changes config: a write option, or a name and a value with no read option. */
function configWrites(args: string[]): boolean {
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (CONFIG_WRITES.test(a) && (a.startsWith("-") || positional.length === 0)) return true;
		if (CONFIG_READS.test(a) && (a.startsWith("-") || positional.length === 0)) return false;
		if (CONFIG_VALUE_OPTIONS.has(a)) i++;
		else if (!a.startsWith("-")) positional.push(a);
	}
	return positional.length >= 2;
}
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_WRITES = new Set(["install", "add", "remove", "i", "uninstall", "ci", "update", "exec"]);
const SCRIPT_RUNNERS = new Set(["python", "python3", "py", "node"]);
/** Commands that run the rest of their words as a command: their options that take a value, and how many leading positional words they take. */
const WRAPPERS = new Map<string, { values: string[]; positional?: number }>([
	["sudo", { values: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group", "--host", "--prompt", "--chdir"] }],
	["doas", { values: ["-u", "-C"] }],
	["env", { values: ["-u", "--unset", "-C", "--chdir"] }],
	["command", { values: [] }],
	["builtin", { values: [] }],
	["wsl", { values: ["-d", "--distribution", "-u", "--user", "--cd", "--shell-type"] }],
	["nohup", { values: [] }],
	["time", { values: ["-f", "--format", "-o", "--output"] }],
	["exec", { values: ["-a"] }],
	["timeout", { values: ["-s", "--signal", "-k", "--kill-after"], positional: 1 }],
	["nice", { values: ["-n", "--adjustment"] }],
	["ionice", { values: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-t"] }],
	["stdbuf", { values: ["-i", "-o", "-e", "--input", "--output", "--error"] }],
	["setsid", { values: [] }],
	["chrt", { values: [], positional: 1 }],
	["taskset", { values: [], positional: 1 }],
]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "pwsh", "powershell", "cmd"]);
const SHELL_BODY_FLAGS = new Set(["-c", "-command", "/c", "/k"]);
const XARGS_VALUE_OPTIONS = new Set(["-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const COMPOUND_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "(", "{"]);
const NON_FILE_TARGETS = new Set(["/dev/stdout", "/dev/stderr", "/dev/null", "NUL", "nul", "&1", "&2"]);

interface Segment {
	words: string[];
	redirectsToFile: boolean;
}

/** A single & that backgrounds a job, not part of >&, <&, &> or &&. */
function isBackgroundAmp(command: string, i: number, current: string): boolean {
	return command[i + 1] !== ">" && !current.endsWith(">") && !current.endsWith("<");
}

/** Splits on && || ; | (and newlines) outside quotes. Keeps quotes in the text. */
function splitSegments(command: string): string[] {
	return splitPipeline(command).map((segment) => segment.text);
}

/** splitSegments, noting each segment that a single | feeds. */
function splitPipeline(command: string): { text: string; piped: boolean }[] {
	const segments: { text: string; piped: boolean }[] = [];
	let piped = false;
	let current = "";
	let quote: string | null = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote) {
			current += c;
			if (c === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
			else if (c === quote) quote = null;
			continue;
		}
		if (c === "\\" && i + 1 < command.length) {
			current += c + command[++i];
		} else if (c === "'" || c === '"') {
			quote = c;
			current += c;
		} else if (c === ";" || c === "\n" || (c === "&" && (command[i + 1] === "&" || isBackgroundAmp(command, i, current))) || (c === "|" && current.endsWith(">") === false)) {
			const pipe = c === "|" && command[i + 1] !== "|";
			if (c === "&" || (c === "|" && command[i + 1] === "|")) i++;
			segments.push({ text: current, piped });
			piped = pipe;
			current = "";
		} else {
			current += c;
		}
	}
	segments.push({ text: current, piped });
	return segments;
}

/** A `$` or backtick in single quotes or escaped is text, not an expansion: words carry it as a private character. */
const LITERAL_DOLLAR = "\uE000";
const LITERAL_TICK = "\uE001";
const literal = (c: string): string => (c === "$" ? LITERAL_DOLLAR : c === "`" ? LITERAL_TICK : c);
/** True when a word from parseSegment has a live expansion: `$x`, `${x}`, `$(...)` or backticks. */
const live = (word: string): boolean => /[$`]/.test(word);
/** Text for a shell that parses it again (bash -c, eval, env -S): its quoted `$` is live there. */
const restore = (text: string): string => text.replace(/\uE000/g, "$").replace(/\uE001/g, "`");

/** Quote-aware word split that also finds unquoted > and >> redirects. Quotes are removed; literal `$` and backticks are marked. */
function parseSegment(text: string): Segment {
	const words: string[] = [];
	let redirectsToFile = false;
	let word = "";
	let hasWord = false;
	let unquotedWord = true;
	let i = 0;
	const flush = () => {
		if (hasWord) words.push(word);
		word = "";
		hasWord = false;
		unquotedWord = true;
	};
	while (i < text.length) {
		const c = text[i];
		if (c === "'" || c === '"') {
			hasWord = true;
			unquotedWord = false;
			const end = c;
			i++;
			while (i < text.length && text[i] !== end) {
				let escaped = end === "'";
				if (end === '"' && text[i] === "\\" && i + 1 < text.length) {
					i++;
					escaped = true;
				}
				word += escaped ? literal(text[i++]) : text[i++];
			}
			i++;
		} else if (c === "\\" && i + 1 < text.length) {
			hasWord = true;
			word += literal(text[i + 1]);
			i += 2;
		} else if (c === ">") {
			// A bare fd number right before > (2>, 1>) belongs to the redirect, not the command.
			if (hasWord && unquotedWord && /^\d+$/.test(word)) {
				word = "";
				hasWord = false;
			} else {
				flush();
			}
			i++;
			if (text[i] === ">") i++;
			if (text[i] === "|") i++;
			while (i < text.length && /\s/.test(text[i])) i++;
			let target = "";
			let targetEnd = i;
			let q: string | null = null;
			while (targetEnd < text.length) {
				const t = text[targetEnd];
				if (q) {
					if (t === q) q = null;
					else target += t;
				} else if (t === "'" || t === '"') q = t;
				else if (/\s/.test(t)) break;
				else target += t;
				targetEnd++;
			}
			i = targetEnd;
			if (!NON_FILE_TARGETS.has(target)) redirectsToFile = true;
		} else if (/\s/.test(c)) {
			flush();
			i++;
		} else {
			hasWord = true;
			word += c;
			i++;
		}
	}
	flush();
	return { words, redirectsToFile };
}

/** Bodies of $(...) and backtick substitutions (live in double quotes, literal in single quotes). */
function substitutions(command: string): string[] {
	const found: string[] = [];
	let quote: string | null = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (c === "\\") i++;
		else if (quote === "'") {
			if (c === "'") quote = null;
		} else if (c === "'" && !quote) quote = c;
		else if (c === '"') quote = quote ? null : c;
		else if (c === "$" && command[i + 1] === "(") {
			let depth = 1;
			let j = i + 2;
			for (; j < command.length && depth > 0; j++) {
				if (command[j] === "(") depth++;
				else if (command[j] === ")") depth--;
			}
			found.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
			i = j - 1;
		} else if (c === "`") {
			const end = command.indexOf("`", i + 1);
			found.push(command.slice(i + 1, end < 0 ? command.length : end));
			if (end < 0) break;
			i = end;
		}
	}
	return found;
}

function baseName(word: string): string {
	const name = word.split(/[\\/]/).pop() ?? word;
	return name.replace(/\.exe$/i, "").toLowerCase();
}

/** First argument that is not an option; skips values of the given value-taking options. */
function firstPositional(args: string[], valueOptions: string[] = []): string | undefined {
	for (let i = 0; i < args.length; i++) {
		if (valueOptions.includes(args[i])) i++;
		else if (!args[i].startsWith("-")) return args[i];
	}
	return undefined;
}

const isAssignment = (word: string): boolean => /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(word);

/** The words a wrapper runs, past its options and its leading positional words (timeout's duration). `env -S` splits its string. */
function unwrap(name: string, args: string[]): string[] {
	const wrapper = WRAPPERS.get(name) as { values: string[]; positional?: number };
	let positional = wrapper.positional ?? 0;
	let i = 0;
	while (i < args.length) {
		const arg = args[i];
		if (arg === "--") return args.slice(i + 1);
		if (name === "env" && (arg === "-S" || arg === "--split-string")) return [...parseSegment(restore(args[i + 1] ?? "")).words, ...args.slice(i + 2)];
		if (wrapper.values.includes(arg)) i += 2;
		else if ((arg.startsWith("-") && (arg.length > 1 || name === "env")) || (name === "env" && isAssignment(arg))) i++;
		else if (positional > 0) {
			positional--;
			i++;
		} else break;
	}
	return args.slice(i);
}

interface CommandWords {
	cmd: string;
	args: string[];
	/** The wrappers passed on the way, with their own options. */
	chain: { name: string; options: string[] }[];
	/** Variable assignments before the command. */
	assignments: string[];
}

/** The command and its arguments, past variable assignments, wrappers (sudo, env, timeout) with their options, and compound keywords. */
function commandWords(segmentWords: string[]): CommandWords | undefined {
	let words = [...segmentWords];
	const chain: CommandWords["chain"] = [];
	const assignments: string[] = [];
	for (;;) {
		if (words.length > 0) words[0] = words[0].replace(/^[({]+(?=.)/, "");
		const first = words[0];
		if (first === undefined) break;
		if (isAssignment(first)) assignments.push(words.shift() as string);
		else if (COMPOUND_KEYWORDS.has(first)) words.shift();
		else if (WRAPPERS.has(baseName(first))) {
			const name = baseName(first);
			const rest = words.slice(1);
			words = unwrap(name, rest);
			chain.push({ name, options: rest.slice(0, Math.max(0, rest.length - words.length)) });
		} else break;
	}
	return words.length === 0 ? undefined : { cmd: baseName(words[0]), args: words.slice(1), chain, assignments };
}

/** The words xargs runs, past its own options. */
function xargsCommand(args: string[]): string[] {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) i += XARGS_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
	return args.slice(i);
}

function segmentWrites(segment: Segment): boolean {
	if (segment.redirectsToFile) return true;
	const found = commandWords(segment.words);
	if (!found) return false;
	const { cmd, args } = found;

	if (SIMPLE_WRITERS.has(cmd) || cmd === "eval") return true;
	if (SHELLS.has(cmd)) {
		const flag = args.findIndex((a) => SHELL_BODY_FLAGS.has(a.toLowerCase()));
		return flag >= 0 && isWriteCommand(restore(args.slice(flag + 1).join(" ")));
	}
	if (cmd === "xargs") return segmentWrites({ words: xargsCommand(args), redirectsToFile: false });
	if (cmd === "find") {
		if (args.includes("-delete")) return true;
		for (let i = 0; i < args.length; i++) {
			if (!FIND_EXEC.has(args[i])) continue;
			let end = i + 1;
			while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
			if (segmentWrites({ words: args.slice(i + 1, end), redirectsToFile: false })) return true;
		}
		return false;
	}
	if (cmd === "sed") return args.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(a));
	if (cmd === "git") {
		let at = 0;
		while (at < args.length && args[at].startsWith("-")) at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
		const sub = args[at];
		if (sub === undefined) return false;
		const rest = args.slice(at + 1);
		if (sub === "branch" || sub === "tag") return refWrites(rest);
		if (sub === "config") return configWrites(rest);
		if (sub === "notes") return !["list", "show", undefined].includes(rest.find((a) => !a.startsWith("-")));
		return GIT_WRITES.has(sub);
	}
	if (PACKAGE_MANAGERS.has(cmd)) {
		const sub = firstPositional(args);
		return sub !== undefined && PACKAGE_WRITES.has(sub);
	}
	if (cmd === "pip" || cmd === "pip3") return firstPositional(args) === "install";
	if (SCRIPT_RUNNERS.has(cmd)) {
		if (args[0] === "-m" && args[1] === "pip") return args[2] === "install";
		const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-p");
		return flag >= 0 && SCRIPT_WRITES.test(args.slice(flag + 1).join(" "));
	}
	return false;
}

/** True when the shell command may change files. Errs toward true when unsure. */
export function isWriteCommand(command: string): boolean {
	return (
		splitSegments(command).some((text) => segmentWrites(parseSegment(text))) || substitutions(command).some(isWriteCommand)
	);
}


// ---- the remote guard: nothing pstack runs merges a pull request or deletes a remote branch ----
// This is the second layer. The first is structural: agents run without GitHub credentials (credentials.ts).

/** Removes heredoc bodies, which are data unless a shell or interpreter reads them (that segment is refused on its own). */
function stripHeredocs(command: string): string {
	return heredocs(command).text;
}

/** The command without its heredoc bodies, and the bodies the shell expands (an unquoted delimiter): their $(...) runs. */
function heredocs(command: string): { text: string; expanded: string[] } {
	const lines = command.split("\n");
	const kept: string[] = [];
	const expanded: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		kept.push(lines[i]);
		const ends = [...lines[i].matchAll(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)].map((m) => ({ tabs: m[1] === "-", quoted: m[2] !== "", word: m[3] }));
		for (const end of ends) {
			const body: string[] = [];
			while (i + 1 < lines.length) {
				i++;
				const line = end.tabs ? lines[i].replace(/^\t+/, "") : lines[i];
				if (line.replace(/\r$/, "") === end.word) break;
				body.push(lines[i]);
			}
			if (!end.quoted) expanded.push(body.join("\n"));
		}
	}
	return { text: kept.join("\n"), expanded };
}

/** The text with quotes and backslashes removed, so `merge''PullRequest` and `GH_CON"FIG_DIR` read as one word. */
const unquote = (text: string): string => text.replace(/['"\\`]/g, "");

/** True when `text` has `char` outside quotes. */
function hasUnquoted(text: string, char: string): boolean {
	let quote: string | null = null;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			if (c === quote) quote = null;
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === char) return true;
	}
	return false;
}

const GH_VALUE_OPTIONS = ["-R", "--repo", "--hostname"];
const GH_API_PATH = /\/(merge|merges)(\/|$|\?)|\/git\/refs(\/|$|\?)/;
const GIT_VALUE_OPTIONS = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"];
/** Remote branches a push may not write, besides any that is not a pstack/ story branch. */
export const BASE_BRANCHES: ReadonlySet<string> = new Set(["main", "master", "trunk", "develop", "development", "production", "release"]);
/** GraphQL mutations that merge, queue a merge, or move or delete a branch ref. */
const MUTATIONS = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|deleteRef|updateRefs?|mergeBranch|createCommitOnBranch)\b/i;
/**
 * Environment that holds or hides the user's credentials. A command that names one is refused (search tools aside): setting,
 * unsetting, un-exporting or reading it are all ways to undo the credential-free environment.
 */
const CREDENTIAL_VARS =
	"GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GIT_CONFIG\\w*|GIT_SSH_COMMAND|GIT_SSH|GIT_ASKPASS|SSH_ASKPASS|GIT_TERMINAL_PROMPT|GCM_\\w+";
const CREDENTIAL_NAME = new RegExp(`(?<![A-Za-z0-9_])(${CREDENTIAL_VARS})(?![A-Za-z0-9_])`, "i");
const CREDENTIAL_TAMPER = [
	/\[(system\.)?environment\]::setenvironmentvariable/i,
	/\bhosts\.yml\b/i,
	/\bgit-credential/i,
	/credential-manager/i,
];
/** Search tools: they may name a credential variable in a pattern. */
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr", "select-string", "sls"]);
/** PowerShell commands that only read the env: drive. */
const ENV_DRIVE_READERS = new Set(["get-childitem", "gci", "dir", "ls", "get-item", "gi", "get-content", "gc", "cat", "type", "test-path", "echo", "write-output", "write-host", "select-string", "sls"]);
/** Wrappers that run their command as another user or with a reset environment. */
const ENV_RESETTERS = new Set(["sudo", "doas", "su", "runuser", "pkexec", "machinectl", "systemd-run"]);
/** Shell builtins that set, unset or un-export variables, or run text pstack cannot see. */
const VARIABLE_BUILTINS = new Set(["export", "unset", "declare", "typeset", "local", "readonly", "read", "printf", "mapfile", "readarray", "getopts", "let", "eval", "source", "."]);
/**
 * git -c and git config keys an agent may set: display and identity only. Everything else can name a credential helper,
 * a remote, a refspec, a hook, an include or a command to run.
 */
const SAFE_GIT_CONFIG =
	/^(user\.(name|email)|color\.[\w.-]+|core\.(quotepath|autocrlf|safecrlf|longpaths|abbrev|filemode|ignorecase|eol)|diff\.(renames|algorithm|context|noprefix|mnemonicprefix|relative|indentheuristic|statgraphwidth|colormoved\w*)|log\.(date|decorate|follow|abbrevcommit|showroot)|format\.pretty|advice\.[\w-]+|column\.[\w-]+|grep\.(linenumber|patterntype|extendedregexp|column|fullname)|i18n\.[\w-]+|init\.defaultbranch|safe\.directory|commit\.gpgsign|tag\.gpgsign|gc\.auto\w*|merge\.conflictstyle|rerere\.enabled|status\.[\w-]+|blame\.[\w-]+|help\.autocorrect|maintenance\.auto|pull\.rebase|rebase\.autosquash|protocol\.version|fetch\.prune)$/i;
const CONFIG_SUBCOMMANDS = new Set(["set", "unset", "get", "list", "edit", "rename-section", "remove-section", "get-regexp", "get-urlmatch"]);
const INTERPRETERS = new Set(["python", "python3", "py", "node", "perl", "ruby", "php", "deno", "bun", "osascript"]);
const EVAL_FLAGS = new Set(["-c", "-e", "-E", "--eval", "-p", "--print", "-r"]);
/** Words in an interpreter one-liner that point at merging or at the GitHub API. */
const ONE_LINER = /merge|deleteRef|api\.github\.com|graphql|--delete|delete-branch|\bgit\s+push\b/i;
const HTTP_CLIENTS = new Set(["curl", "wget", "http", "https", "xh", "invoke-webrequest", "invoke-restmethod", "iwr", "irm"]);
const HTTP_DATA_FLAGS = /^(-d|--data.*|-F|--form.*|--json|-T|--upload-file|--post-data.*|--post-file.*|--body-data.*|--body-file.*|-body|-infile)$/i;
/** Options of shells and interpreters that take a value, so the next word is not the script. */
const RUNNER_VALUE_OPTIONS = ["-o", "-O", "--rcfile", "--init-file", "-r", "--require", "--import", "--loader", "-W", "-X", "-I"];

/** gh pr merge, gh pr close --delete-branch, gh api calls that delete, merge or move refs, aliases and the token. */
function ghForbidden(args: string[]): string | undefined {
	const positional = args.filter((a, i) => !a.startsWith("-") && !GH_VALUE_OPTIONS.includes(args[i - 1] ?? ""));
	const [group, sub] = positional;
	if ((group !== undefined && live(group)) || (sub !== undefined && live(sub))) return "gh with its command in an expansion (pstack cannot read it)";
	if (args.some((a) => a.startsWith("-") && live(a))) return "gh with an option in an expansion (pstack cannot read it)";
	if ((group === "api" || (group === "pr" && sub === "close")) && args.some(live)) return `gh ${group} with an expansion in its arguments (pstack cannot read it)`;
	if (group === "pr" && sub === "merge") return "gh pr merge";
	if (group === "repo" && sub === "sync" && args.some((a) => a === "--force")) return "gh repo sync --force (it resets a remote branch)";
	if (group === "pr" && sub === "close" && args.some((a) => a === "--delete-branch" || a === "-d")) return "gh pr close --delete-branch";
	if (group === "alias" && (sub === "set" || sub === "import")) return "gh alias set (an alias hides what runs)";
	if (group === "auth" && (sub !== "status" || args.some((a) => a === "-t" || a === "--show-token"))) return `gh auth ${sub ?? ""} (GitHub credentials)`;
	if (group !== "api") return undefined;
	const method = args.flatMap((a, i) => {
		if (a === "-X" || a === "--method") return [args[i + 1] ?? ""];
		const joined = /^(?:-X|--method=)(.+)$/.exec(a);
		return joined ? [joined[1]] : [];
	});
	if (method.some((m) => m.toUpperCase() === "DELETE")) return "gh api DELETE";
	if (positional.slice(1).some((p) => GH_API_PATH.test(`/${p.replace(/^\/+/, "")}`))) return "gh api on a merge or git refs path";
	if (positional[1]?.replace(/^\/+/, "") === "graphql" && args.some((a, i) => a === "--input" || /^--input=/.test(a) || (/^(-f|-F|--field|--raw-field)$/.test(args[i - 1] ?? "") && /=@/.test(a)) || /^(-f|-F)\S*=@/.test(a))) {
		return "gh api graphql with a query from a file (pstack cannot read it)";
	}
	return undefined;
}

/** A push refspec's destination branch, or "" for a delete (`:branch`, an empty source). */
function pushDestination(spec: string): string {
	const bare = spec.replace(/^\+/, "");
	if (bare.startsWith(":")) return "";
	const dst = bare.includes(":") ? bare.slice(bare.lastIndexOf(":") + 1) : bare;
	return dst.replace(/^refs\/heads\//, "");
}

/** git push that deletes, prunes, mirrors, or writes a branch other than a pstack/ story branch; git aliases and credentials. */
function gitForbidden(args: string[]): string | undefined {
	// git's own options, before the subcommand: -c and --config-env set config for this run.
	let at = 0;
	// Which repository git runs in: its -C folders, and --git-dir and --work-tree as given.
	const chdirs: string[] = [];
	const repoOptions: string[] = [];
	while (at < args.length && args[at].startsWith("-")) {
		const arg = args[at];
		if (arg === "-C") chdirs.push(args[at + 1] ?? "");
		else if (/^--(git-dir|work-tree)=/.test(arg)) repoOptions.push(arg);
		else if (arg === "--git-dir" || arg === "--work-tree") repoOptions.push(arg, args[at + 1] ?? "");
		if (arg === "--config-env" || arg.startsWith("--config-env=")) return "git --config-env (config from the environment)";
		const value = arg === "-c" ? args[at + 1] ?? "" : /^-c(.+)/.exec(arg)?.[1];
		if (value !== undefined) {
			if (live(value)) return "git -c with an expansion (pstack cannot read it)";
			const key = value.split("=")[0].trim();
			if (!SAFE_GIT_CONFIG.test(key)) return `git -c ${key} (only display and identity settings)`;
		}
		at += GIT_VALUE_OPTIONS.includes(arg) ? 2 : 1;
	}
	const sub = args[at];
	if (sub === undefined) return undefined;
	if (live(sub)) return "git with its command in an expansion (pstack cannot read it)";
	const rest = args.slice(at + 1);
	if (rest.some((a) => a.startsWith("-") && live(a))) return `git ${sub} with an option in an expansion (pstack cannot read it)`;
	if (sub === "credential" || sub.startsWith("credential-")) return `git ${sub} (GitHub credentials)`;
	if (sub === "config") {
		if (rest.some((a) => /^(alias|credential)\./i.test(a))) return "git config alias or credential";
		if (rest.some(live)) return "git config with an expansion (pstack cannot read it)";
		const positional = rest.filter((a, i) => !a.startsWith("-") && !CONFIG_VALUE_OPTIONS.has(rest[i - 1] ?? ""));
		const key = CONFIG_SUBCOMMANDS.has(positional[0] ?? "") ? positional[1] : positional[0];
		if (configWrites(rest) && key !== undefined && !SAFE_GIT_CONFIG.test(key)) return `git config ${key} (only display and identity settings)`;
		return undefined;
	}
	if (sub !== "push") return undefined;
	if (!pushContext) return "git push (pstack pushes story branches itself; agents never push)";
	if (rest.some(live)) return "git push with an expansion (pstack cannot read where it pushes)";
	if (rest.includes("--mirror")) return "git push --mirror";
	if (rest.includes("--all") || rest.includes("--branches")) return "git push --all";
	if (rest.includes("--prune")) return "git push --prune";
	if (rest.some((a) => a === "--delete" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a))) return "git push --delete";
	const pushOptions = rest.flatMap((a, i) => (a === "-o" || a === "--push-option" ? [rest[i + 1] ?? ""] : /^--push-option=(.*)/.exec(a)?.slice(1) ?? []));
	if (pushOptions.some((o) => /merge/i.test(o))) return "git push with a merge push option";
	const values = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"];
	const positional = rest.filter((a, i) => !a.startsWith("-") && !values.includes(rest[i - 1] ?? ""));
	const repo = pushRepo(chdirs, repoOptions);
	if (typeof repo === "string") return `git push: ${repo}`;
	if (repo.mappings) {
		const keys = repo.mappings.split(/\r?\n/).join("; ");
		return `git push where git config decides where a push lands (${keys}). Remove it (git config --<scope> --unset <key>), then push again`;
	}
	const bases = new Set([...BASE_BRANCHES, ...repo.base]);
	const current = repo.current;
	const onBase = current !== undefined && repo.base.includes(current);
	const specs = positional.slice(1);
	// With no refspec, or HEAD or @ alone, the destination is the branch checked out (or whatever config maps it to).
	if (onBase && (specs.length === 0 || specs.some((spec) => /^\+?(HEAD|@)$/.test(spec)))) return `git push while on ${current}, the base branch`;
	for (const spec of specs) {
		const dst = pushDestination(spec);
		if (dst === "") return "git push :branch";
		if (dst.includes("*")) return `git push to ${dst}`;
		if (spec.includes(":") ? !dst.startsWith("pstack/") : bases.has(dst)) return `git push to ${dst} (only pstack/ story branches)`;
	}
	return undefined;
}

/** A shell or interpreter that runs a one-liner, or reads its program from stdin. */
function runnerForbidden(cmd: string, args: string[], text: string, piped: boolean): string | undefined {
	const shell = SHELLS.has(cmd);
	if (shell) {
		if ((cmd === "pwsh" || cmd === "powershell") && args.some((a) => /^-(e|ec|enc|encodedcommand)$/i.test(a))) return "an encoded PowerShell command";
		const flag = args.findIndex((a) => SHELL_BODY_FLAGS.has(a.toLowerCase()));
		if (flag >= 0) return remoteCheck(restore(args.slice(flag + 1).join(" ")));
	} else {
		const flag = cmd === "deno" ? args.indexOf("eval") : args.findIndex((a) => EVAL_FLAGS.has(a));
		if (flag >= 0) {
			const program = args.slice(flag + 1).join(" ");
			const joined = program.replace(/['"`+\s]/g, "");
			return ONE_LINER.test(program) || ONE_LINER.test(joined) ? `a ${cmd} one-liner that mentions merging or the GitHub API` : undefined;
		}
		if (args[0] === "-m") return undefined;
	}
	const fed = piped || hasUnquoted(text, "<");
	if (!fed) return undefined;
	const script = args.filter((a, i) => !a.startsWith("<") && !(args[i - 1] ?? "").startsWith("<"));
	const reads = args.includes("-s") || args.includes("-") || firstPositional(script, RUNNER_VALUE_OPTIONS) === undefined;
	return reads ? `${cmd} reading its program from stdin (pstack cannot see what runs)` : undefined;
}

/** curl, wget and PowerShell web calls to the GitHub API that write, or that touch a merge or refs path. */
function httpForbidden(cmd: string, args: string[], text: string, line: string): string | undefined {
	const methods = args.flatMap((a, i) => (/^(-X|--request|--method|-method)$/i.test(a) ? [args[i + 1] ?? ""] : /^(?:-X|--request=|--method=)(.+)$/i.exec(a)?.slice(1) ?? []));
	const positionalMethod = (cmd === "http" || cmd === "https" || cmd === "xh") && args.some((a) => /^(POST|PUT|PATCH|DELETE)$/i.test(a));
	const writes = methods.some((m) => m.toUpperCase() !== "GET") || positionalMethod || args.some((a) => HTTP_DATA_FLAGS.test(a));
	// The URL can sit in a variable set earlier on the line, split by quotes.
	const seen = `${text}\n${unquote(text)}\n${unquote(line)}`;
	if (/api\.github\.com|\/api\/v3\/|\/graphql\b/i.test(seen)) {
		if (writes) return `${cmd} writing to the GitHub API`;
		if (/\/pulls\/\d+\/merge|\/merges\b|\/git\/refs|\/graphql\b/i.test(seen)) return `${cmd} on a merge, refs or graphql path of the GitHub API`;
	}
	const authed = args.some(
		(a, i) =>
			/^(-u|--user|--oauth2-bearer|-n|--netrc\S*|-K|--config|-headers?)$/i.test(a) ||
			(/^(-H|--header)$/i.test(args[i - 1] ?? "") && /authorization|token|bearer/i.test(a)) ||
			/^--header=.*(authorization|token|bearer)/i.test(a),
	);
	const valued = /^(-H|--header|-d|--data\S*|-u|--user|-o|--output|-X|--request|-F|--form|-A|--user-agent|-e|--referer)$/i;
	const hiddenUrl = args.some((a, i) => live(a) && !a.startsWith("-") && !valued.test(args[i - 1] ?? "") && !/^https?:\/\/[^$`/]+(\/|$)/i.test(a));
	if (writes && authed && hiddenUrl) return `${cmd} writing with credentials to a URL in an expansion (pstack cannot read it)`;
	return undefined;
}

/** Strips grouping characters PowerShell and shells put on a word: `{gh`, `(git`. */
const bareWord = (word: string): string => baseName(word.replace(/^[({&.]+/, "").replace(/[)}]+$/, ""));

/** Arguments of a variable builtin that name a variable through an expansion, so pstack cannot tell which one it changes. */
function builtinProblem(cmd: string, args: string[]): string | undefined {
	const hidden = `${cmd} with a variable name in an expansion (pstack cannot tell which variable it changes)`;
	if (cmd === "eval") return args.some((a) => live(restore(a))) ? "eval of an expansion (pstack cannot read what runs)" : undefined;
	if (cmd === "source" || cmd === ".") {
		const stream = args.some((a) => live(a) || a.startsWith("<(") || a === "-" || /^\/dev\/(stdin|fd\/)|^\/proc\/self\/fd\//.test(a));
		return stream ? `${cmd} of a stream or an expansion (pstack cannot read what runs)` : undefined;
	}
	if (cmd === "printf") {
		const at = args.findIndex((a) => a === "-v" || /^-v./.test(a));
		const name = at < 0 ? undefined : args[at] === "-v" ? args[at + 1] : args[at].slice(2);
		return name !== undefined && live(name) ? hidden : undefined;
	}
	if (["unset", "read", "mapfile", "readarray", "getopts"].includes(cmd)) return args.some((a) => !a.startsWith("-") && live(a)) ? hidden : undefined;
	if (cmd === "let") return args.some((a) => a.includes("=") && live(a.slice(0, a.indexOf("=")))) ? hidden : undefined;
	// export, declare, typeset, local, readonly: the name before =, and with -n (a reference) the name after it too.
	const reference = args.some((a) => /^-[A-Za-z]*n/.test(a));
	for (const arg of args) {
		if (/^[-+]/.test(arg)) continue;
		const eq = arg.search(/\+?=/);
		if (live(eq < 0 ? arg : arg.slice(0, eq)) || (reference && eq >= 0 && live(arg.slice(eq)))) return hidden;
	}
	return undefined;
}

/** What in this segment undoes the credential-free environment: naming a credential variable, an env reset, a hidden name. */
function credentialEnvProblem(text: string, found: CommandWords | undefined): string | undefined {
	const plain = unquote(text);
	const named = CREDENTIAL_NAME.exec(plain)?.[1];
	if (!found) return named ? `setting ${named} (pstack's credential-free environment)` : undefined;
	const { cmd, args, chain, assignments } = found;
	for (const link of chain) {
		if (ENV_RESETTERS.has(link.name)) return `${link.name} (it runs the command as another user, with a reset environment)`;
		if (link.name === "env" && link.options.some((o) => /^(-i|-|--ignore-environment|-u.*|--unset(=.*)?)$/.test(o))) return "env -i or -u (a change to the credential environment)";
		if (link.name === "exec" && link.options.some((o) => /^-[A-Za-z]*c/.test(o))) return "exec -c (an empty environment)";
	}
	const gitSub = cmd === "git" ? args.find((a) => !a.startsWith("-")) : undefined;
	const searcher = chain.length === 0 && assignments.length === 0 && (SEARCHERS.has(cmd) || ["grep", "log", "show", "diff", "blame"].includes(gitSub ?? ""));
	if (named && !searcher) return `a command that names ${named} (pstack's credential-free environment)`;
	if (VARIABLE_BUILTINS.has(cmd)) {
		const problem = builtinProblem(cmd, args);
		if (problem) return problem;
	}
	if (/(?<![\w$:{])env:/i.test(plain) && !ENV_DRIVE_READERS.has(cmd)) return "a change to the env: drive (pstack's credential-free environment)";
	if ((cmd === "start-process" || cmd === "saps" || cmd === "start") && args.some((a) => /^-us(e(n\w*)?)?$/i.test(a))) return "Start-Process -UseNewEnvironment";
	if (/\(\([^;)]*[$`][^;)=]*[^=!<>]=(?!=)/.test(text)) return "an arithmetic assignment through an expansion (pstack cannot tell which variable it changes)";
	return undefined;
}

function segmentForbidden(text: string, piped: boolean, line: string): string | undefined {
	const { words } = parseSegment(text);
	const found = commandWords(words);
	const env = credentialEnvProblem(text, found);
	if (env) return env;
	if (!found) return undefined;
	const { cmd, args } = found;
	if (/^[$`]/.test(cmd) && (/\b(gh|git)\b|merge|delete|graphql/i.test(line) || args.some(live) || /GH_|GIT_|TOKEN|GCM|ASKPASS/i.test(unquote(line)))) {
		return "a command run from a variable or substitution";
	}
	if (cmd === "gh" || cmd === "git") {
		const hit = cmd === "gh" ? ghForbidden(args) : gitForbidden(args);
		if (hit) return hit;
	}
	if (cmd === "eval") return remoteCheck(restore(args.join(" ")));
	if (cmd === "xargs") return segmentForbidden(xargsCommand(args).join(" "), false, line);
	if (SHELLS.has(cmd) || INTERPRETERS.has(cmd)) {
		const runner = runnerForbidden(cmd, args, text, piped);
		if (runner) return runner;
	}
	if (HTTP_CLIENTS.has(cmd)) {
		const http = httpForbidden(cmd, args, text, line);
		if (http) return http;
	}
	if (/\b(invoke-expression|iex)\b/i.test(text) && /\b(gh|git)\b|merge|delete/i.test(line)) return "Invoke-Expression";
	if (/\b(start-process|saps)\b/i.test(text) && /\b(gh|git)(\.exe)?\b/i.test(text)) return "Start-Process running gh or git";
	// gh and git anywhere in the words, as in `Invoke-Command { gh pr merge 1 }` or `start gh ...`.
	for (let i = 0; i < words.length; i++) {
		const name = bareWord(words[i]);
		const rest = words.slice(i + 1).map((w) => w.replace(/[)}]+$/, ""));
		const hit = name === "gh" ? ghForbidden(rest) : name === "git" ? gitForbidden(rest) : undefined;
		if (hit) return hit;
	}
	return undefined;
}

/** What in the whole text refuses it, before any parsing: GraphQL mutations and credential tampering. */
function textForbidden(command: string): string | undefined {
	for (const text of [command, unquote(command)]) {
		if (MUTATIONS.test(text) && /graphql|\bgh\b|api\.github\.com/i.test(text)) return `the GraphQL mutation ${MUTATIONS.exec(text)?.[1]}`;
		if (CREDENTIAL_TAMPER.some((pattern) => pattern.test(text))) return "a change to the GitHub or git credential environment";
	}
	return undefined;
}

/**
 * What in the command would merge a pull request or delete a remote branch, if anything.
 * pstack blocks these in every session, in any mode: the user merges and deletes. Best effort: it reads the command's text,
 * so a script file it cannot see is the credential-free environment's job.
 */
export function isForbiddenRemote(command: string, push?: PushContext): string | undefined {
	const outer = [pushContext, shellDir, repoCache] as const;
	pushContext = push;
	shellDir = push?.cwd;
	repoCache = new Map();
	try {
		return remoteCheck(command);
	} finally {
		[pushContext, shellDir, repoCache] = outer;
	}
}

/**
 * Where a git push may go. Only the main session with orchestrator mode off, which the user drives, passes one: everywhere
 * else the extension does all pushing and any agent `git push` is refused.
 */
export interface PushContext {
	/** The session's folder, where the command starts. */
	cwd: string;
	/**
	 * The repository git would push from in `dir` (absolute) with git's `--git-dir` and `--work-tree` options as given, or
	 * why there is none.
	 */
	repo(dir: string, options: string[]): PushRepo | string;
}

export interface PushRepo {
	/** The base branch: origin/HEAD's target, or the usual names when origin/HEAD is not set. */
	base: readonly string[];
	/** The branch checked out, if any. */
	current?: string;
	/** Config that decides where a push lands (remote.*.push, remote.*.mirror, push.default), one "scope key value" a line. */
	mappings?: string;
}

/** The push context of the isForbiddenRemote call in progress, for the nested checks it makes. */
let pushContext: PushContext | undefined;
/** The folder the shell is in at this point of the command, or why pstack cannot tell. */
let shellDir: string | { unknown: string } | undefined;
/** The repositories looked up during this isForbiddenRemote call: each lookup runs git. */
let repoCache = new Map<string, PushRepo | string>();

const CHANGE_DIR = new Set(["cd", "pushd", "chdir", "set-location", "sl", "push-location"]);
const LEAVE_DIR = new Set(["popd", "pop-location", "eval", "source", "."]);

/** A path as the shell would read it, from `base`: ~ is the home folder, and on Windows /c/... is C:/... */
function resolveDir(base: string, target: string): string {
	let dir = target.replace(/^~(?=$|[\\/])/, homedir());
	if (process.platform === "win32") dir = dir.replace(/^\/([A-Za-z])(?=$|\/)/, "$1:");
	return resolve(base, dir);
}

/** The folder a cd, pushd or Set-Location names, "-" for the previous one, or undefined for the home folder. */
function cdTarget(args: string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		if (/^-(literal)?path$/i.test(args[i])) return args[i + 1];
		if (args[i] === "-") return "-";
		if (!args[i].startsWith("-")) return args[i];
	}
	return undefined;
}

/** Follows the shell's folder through one segment of a command: cd and its kin, and GIT_DIR or GIT_WORK_TREE. */
function trackDir(segment: { text: string; piped: boolean }): void {
	const here = shellDir;
	if (typeof here !== "string") return;
	if (/\bGIT_(DIR|WORK_TREE)\s*=/i.test(segment.text)) {
		shellDir = { unknown: "GIT_DIR or GIT_WORK_TREE is set" };
		return;
	}
	const found = commandWords(parseSegment(segment.text).words);
	const name = found?.cmd.toLowerCase();
	if (!found || name === undefined) return;
	if (LEAVE_DIR.has(name)) shellDir = { unknown: `${name} can change the folder` };
	if (!CHANGE_DIR.has(name)) return;
	const target = cdTarget(found.args);
	if (/^\s*[({]/.test(segment.text) || segment.piped) shellDir = { unknown: `${name} in a subshell or pipeline` };
	else if (target === undefined || target === "-" || live(target)) shellDir = { unknown: `${name} ${target ?? ""}`.trim() };
	else shellDir = resolveDir(here, restore(target));
}

/** The repository a git push runs in, after the shell's folder and git's -C, --git-dir and --work-tree, or why not. */
function pushRepo(chdirs: string[], options: string[]): PushRepo | string {
	const context = pushContext as PushContext;
	if (typeof shellDir !== "string") return `pstack cannot tell which repository it pushes from (${shellDir?.unknown ?? "no folder"})`;
	if ([...chdirs, ...options].some(live)) return "pstack cannot tell which repository it pushes from (-C, --git-dir or --work-tree holds an expansion)";
	let dir = shellDir;
	for (const chdir of chdirs) dir = resolveDir(dir, restore(chdir));
	const key = [dir, ...options].join("\0");
	if (!repoCache.has(key)) repoCache.set(key, context.repo(dir, options.map(restore)));
	return repoCache.get(key) as PushRepo | string;
}

function remoteCheck(command: string): string | undefined {
	// A nested shell or a substitution starts in the folder it was called from, and its cd stays inside it.
	const start = shellDir;
	try {
		const raw = textForbidden(command);
		if (raw) return raw;
		const { text, expanded } = heredocs(command);
		// The shell runs $(...) in a heredoc body whose delimiter is not quoted.
		for (const body of expanded.flatMap(substitutions)) {
			shellDir = start;
			const found = remoteCheck(body);
			if (found) return found;
		}
		shellDir = start;
		for (const segment of splitPipeline(text)) {
			trackDir(segment);
			const found = segmentForbidden(segment.text, segment.piped, text);
			if (found) return found;
		}
		for (const body of substitutions(text)) {
			shellDir = start;
			const found = remoteCheck(body);
			if (found) return found;
		}
		return undefined;
	} finally {
		shellDir = start;
	}
}

/** A tool, MCP tools included, whose name says it merges or deletes or moves a branch ref. */
export function isForbiddenTool(toolName: string): boolean {
	return /merge|delete[_-]?(branch|ref)|update[_-]?ref/i.test(toolName);
}

const ISSUE_API = /^\/?repos\/[^/\s]+\/[^/\s]+\/issues\/\d+$/;
const SUB_ISSUES_API = /^\/?repos\/[^/\s]+\/[^/\s]+\/issues\/\d+\/sub_issues$/;

/** One gh command the issue writer may run, or why not. */
function issueCommandProblem(words: string[]): string | undefined {
	const [cmd, ...args] = words;
	if (baseName(cmd) !== "gh") return `${cmd} is not one of the issue writer's gh commands`;
	const positional = args.filter((a, i) => !a.startsWith("-") && !a.startsWith("<<") && !GH_VALUE_OPTIONS.includes(args[i - 1] ?? ""));
	const [group, sub] = positional;
	const pair = `${group ?? ""} ${sub ?? ""}`;
	if (args.some((a) => a.startsWith("<<")) && pair !== "issue create") return "a heredoc outside gh issue create";
	if (["repo view", "label list", "issue create", "issue view", "issue list"].includes(pair)) return undefined;
	if (group !== "api") return `gh ${pair.trim()} is not one of the issue writer's gh commands`;
	const path = positional[1] ?? "";
	const flags = args.filter((a) => a.startsWith("-"));
	const jq = (i: number) => args[i - 1] === "--jq" || args[i - 1] === "-q";
	const extra = args.filter((a, i) => a !== path && a !== "api" && !jq(i) && !["--jq", "-q", "--silent"].includes(a) && !/^--jq=/.test(a));
	if (ISSUE_API.test(path) && extra.length === 0) return undefined;
	if (SUB_ISSUES_API.test(path) && flags.filter((f) => f !== "--silent").join(" ") === "-F" && extra.length === 2 && extra[0] === "-F" && /^sub_issue_id=\d+$/.test(extra[1])) return undefined;
	return `gh api ${path} with ${extra.join(" ") || "that path"} is not one of the issue writer's calls`;
}

/**
 * Why the issue writer's bash may not run this, if it may not. It is the one credentialed role, so it runs only its gh commands:
 * gh repo view, gh label list, gh issue create|view|list, and gh api reads of an issue or its sub-issue link. No pipes, no
 * substitutions, no redirects, nothing else.
 */
export function issueWriterProblem(command: string): string | undefined {
	if (substitutions(command).length > 0) return "a command substitution";
	if (/<<</.test(command)) return "a herestring";
	const { text, expanded } = heredocs(command);
	// The issue writer holds the user's token: no expansion may put a variable's value into an issue.
	if (expanded.some((body) => /[$`]/.test(body))) return "an expansion in a heredoc (quote its delimiter: <<'EOF')";
	for (const segment of splitPipeline(text)) {
		if (segment.piped) return "a pipe";
		const { words, redirectsToFile } = parseSegment(segment.text);
		if (words.length === 0) continue;
		if (redirectsToFile) return "a redirect to a file";
		if (words.some(live)) return "an expansion ($VAR): write the text out";
		const problem = issueCommandProblem(words);
		if (problem) return problem;
	}
	return undefined;
}
