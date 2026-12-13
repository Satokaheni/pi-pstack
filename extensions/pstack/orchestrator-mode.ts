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

/** Quote-aware word split that also finds unquoted > and >> redirects. */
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
				if (end === '"' && text[i] === "\\" && i + 1 < text.length) i++;
				word += text[i++];
			}
			i++;
		} else if (c === "\\" && i + 1 < text.length) {
			hasWord = true;
			word += text[i + 1];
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

const isAssignment = (word: string): boolean => /^[A-Za-z_]\w*=/.test(word);

/** The words a wrapper runs, past its options and its leading positional words (timeout's duration). `env -S` splits its string. */
function unwrap(name: string, args: string[]): string[] {
	const wrapper = WRAPPERS.get(name) as { values: string[]; positional?: number };
	let positional = wrapper.positional ?? 0;
	let i = 0;
	while (i < args.length) {
		const arg = args[i];
		if (arg === "--") return args.slice(i + 1);
		if (name === "env" && (arg === "-S" || arg === "--split-string")) return [...parseSegment(args[i + 1] ?? "").words, ...args.slice(i + 2)];
		if (wrapper.values.includes(arg)) i += 2;
		else if ((arg.startsWith("-") && arg.length > 1) || (name === "env" && isAssignment(arg))) i++;
		else if (positional > 0) {
			positional--;
			i++;
		} else break;
	}
	return args.slice(i);
}

/** The command and its arguments, past variable assignments, wrappers (sudo, env, timeout) with their options, and compound keywords. */
function commandWords(segmentWords: string[]): { cmd: string; args: string[] } | undefined {
	let words = [...segmentWords];
	for (;;) {
		if (words.length > 0) words[0] = words[0].replace(/^[({]+(?=.)/, "");
		const first = words[0];
		if (first === undefined) break;
		if (isAssignment(first) || COMPOUND_KEYWORDS.has(first)) words.shift();
		else if (WRAPPERS.has(baseName(first))) words = unwrap(baseName(first), words.slice(1));
		else break;
	}
	return words.length === 0 ? undefined : { cmd: baseName(words[0]), args: words.slice(1) };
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
		return flag >= 0 && isWriteCommand(args.slice(flag + 1).join(" "));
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
	const lines = command.split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		kept.push(lines[i]);
		const ends = [...lines[i].matchAll(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)].map((m) => ({ tabs: m[1] === "-", word: m[3] }));
		for (const end of ends) {
			while (i + 1 < lines.length) {
				i++;
				const line = end.tabs ? lines[i].replace(/^\t+/, "") : lines[i];
				if (line.replace(/\r$/, "") === end.word) break;
			}
		}
	}
	return kept.join("\n");
}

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
const BASE_BRANCHES = new Set(["main", "master", "trunk", "develop", "development", "production", "release"]);
/** GraphQL mutations that merge, queue a merge, or move or delete a branch ref. */
const MUTATIONS = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|deleteRef|updateRefs?|mergeBranch|createCommitOnBranch)\b/i;
/** Environment that holds or hides the user's credentials: an agent must not set or unset it. */
const CREDENTIAL_VARS =
	"GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GIT_CONFIG_\\w+|GIT_SSH_COMMAND|GIT_SSH|GIT_ASKPASS|SSH_ASKPASS|GCM_\\w+";
const CREDENTIAL_TAMPER = [
	new RegExp(`\\b(${CREDENTIAL_VARS})\\b['"\\]]*\\s*=(?!=)`, "i"),
	new RegExp(`\\bunset\\b[^;&|\\n]*\\b(${CREDENTIAL_VARS})\\b`, "i"),
	new RegExp(`\\benv\\b[^;&|\\n]*\\s(-i|--ignore-environment|-u|--unset)(\\s|=|$)`, "i"),
	/\bremove-item\s+env:/i,
	/\[environment\]::setenvironmentvariable/i,
	/\bhosts\.yml\b/i,
	/\bgit-credential/i,
	/credential-manager/i,
];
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
	if (group === "pr" && sub === "merge") return "gh pr merge";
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
	for (let i = 0; i < args.length; i++) {
		const value = args[i] === "-c" ? args[i + 1] ?? "" : /^-c(.+)/.exec(args[i])?.[1];
		if (value !== undefined && /^\s*(alias|credential)\./i.test(value)) return `git -c ${value.split("=")[0]} (aliases and credentials)`;
	}
	const sub = firstPositional(args, GIT_VALUE_OPTIONS);
	if (sub === undefined) return undefined;
	const rest = args.slice(args.indexOf(sub) + 1);
	if (sub === "credential" || sub.startsWith("credential-")) return `git ${sub} (GitHub credentials)`;
	if (sub === "config" && rest.some((a) => /^(alias|credential)\./i.test(a))) return "git config alias or credential";
	if (sub !== "push") return undefined;
	if (rest.includes("--mirror")) return "git push --mirror";
	if (rest.includes("--all") || rest.includes("--branches")) return "git push --all";
	if (rest.includes("--prune")) return "git push --prune";
	if (rest.some((a) => a === "--delete" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a))) return "git push --delete";
	const pushOptions = rest.flatMap((a, i) => (a === "-o" || a === "--push-option" ? [rest[i + 1] ?? ""] : /^--push-option=(.*)/.exec(a)?.slice(1) ?? []));
	if (pushOptions.some((o) => /merge/i.test(o))) return "git push with a merge push option";
	const values = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"];
	const positional = rest.filter((a, i) => !a.startsWith("-") && !values.includes(rest[i - 1] ?? ""));
	for (const spec of positional.slice(1)) {
		const dst = pushDestination(spec);
		if (dst === "") return "git push :branch";
		if (dst.includes("*")) return `git push to ${dst}`;
		if (spec.includes(":") ? !dst.startsWith("pstack/") : BASE_BRANCHES.has(dst)) return `git push to ${dst} (only pstack/ story branches)`;
	}
	return undefined;
}

/** A shell or interpreter that runs a one-liner, or reads its program from stdin. */
function runnerForbidden(cmd: string, args: string[], text: string, piped: boolean): string | undefined {
	const shell = SHELLS.has(cmd);
	if (shell) {
		if ((cmd === "pwsh" || cmd === "powershell") && args.some((a) => /^-(e|ec|enc|encodedcommand)$/i.test(a))) return "an encoded PowerShell command";
		const flag = args.findIndex((a) => SHELL_BODY_FLAGS.has(a.toLowerCase()));
		if (flag >= 0) return isForbiddenRemote(args.slice(flag + 1).join(" "));
	} else {
		const flag = cmd === "deno" ? args.indexOf("eval") : args.findIndex((a) => EVAL_FLAGS.has(a));
		if (flag >= 0) return ONE_LINER.test(args.slice(flag + 1).join(" ")) ? `a ${cmd} one-liner that mentions merging or the GitHub API` : undefined;
		if (args[0] === "-m") return undefined;
	}
	const fed = piped || hasUnquoted(text, "<");
	if (!fed) return undefined;
	const script = args.filter((a, i) => !a.startsWith("<") && !(args[i - 1] ?? "").startsWith("<"));
	const reads = args.includes("-s") || args.includes("-") || firstPositional(script, RUNNER_VALUE_OPTIONS) === undefined;
	return reads ? `${cmd} reading its program from stdin (pstack cannot see what runs)` : undefined;
}

/** curl, wget and PowerShell web calls to the GitHub API that write, or that touch a merge or refs path. */
function httpForbidden(cmd: string, args: string[], text: string): string | undefined {
	if (!/api\.github\.com|\/api\/v3\/|\/graphql\b/i.test(text)) return undefined;
	const methods = args.flatMap((a, i) => (/^(-X|--request|--method|-method)$/i.test(a) ? [args[i + 1] ?? ""] : /^(?:-X|--request=|--method=)(.+)$/i.exec(a)?.slice(1) ?? []));
	const positionalMethod = (cmd === "http" || cmd === "https" || cmd === "xh") && args.some((a) => /^(POST|PUT|PATCH|DELETE)$/i.test(a));
	if (methods.some((m) => m.toUpperCase() !== "GET") || positionalMethod || args.some((a) => HTTP_DATA_FLAGS.test(a))) return `${cmd} writing to the GitHub API`;
	if (/\/pulls\/\d+\/merge|\/merges\b|\/git\/refs|\/graphql\b/i.test(text)) return `${cmd} on a merge, refs or graphql path of the GitHub API`;
	return undefined;
}

/** Strips grouping characters PowerShell and shells put on a word: `{gh`, `(git`. */
const bareWord = (word: string): string => baseName(word.replace(/^[({&.]+/, "").replace(/[)}]+$/, ""));

function segmentForbidden(text: string, piped: boolean, line: string): string | undefined {
	const { words } = parseSegment(text);
	const found = commandWords(words);
	if (!found) return undefined;
	const { cmd, args } = found;
	if (/^[$`]/.test(cmd) && /\b(gh|git)\b|merge|delete/i.test(line)) return "a command run from a variable or substitution";
	if (cmd === "gh" || cmd === "git") {
		const hit = cmd === "gh" ? ghForbidden(args) : gitForbidden(args);
		if (hit) return hit;
	}
	if (cmd === "eval") return isForbiddenRemote(args.join(" "));
	if (cmd === "xargs") return segmentForbidden(xargsCommand(args).join(" "), false, line);
	if (SHELLS.has(cmd) || INTERPRETERS.has(cmd)) {
		const runner = runnerForbidden(cmd, args, text, piped);
		if (runner) return runner;
	}
	if (HTTP_CLIENTS.has(cmd)) {
		const http = httpForbidden(cmd, args, text);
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
	if (MUTATIONS.test(command) && /graphql|\bgh\b|api\.github\.com/i.test(command)) return `the GraphQL mutation ${MUTATIONS.exec(command)?.[1]}`;
	if (CREDENTIAL_TAMPER.some((pattern) => pattern.test(command))) return "a change to the GitHub or git credential environment";
	return undefined;
}

/**
 * What in the command would merge a pull request or delete a remote branch, if anything.
 * pstack blocks these in every session, in any mode: the user merges and deletes. Best effort: it reads the command's text,
 * so a script file it cannot see is the credential-free environment's job.
 */
export function isForbiddenRemote(command: string): string | undefined {
	const raw = textForbidden(command);
	if (raw) return raw;
	const text = stripHeredocs(command);
	for (const segment of splitPipeline(text)) {
		const found = segmentForbidden(segment.text, segment.piped, text);
		if (found) return found;
	}
	for (const body of substitutions(text)) {
		const found = isForbiddenRemote(body);
		if (found) return found;
	}
	return undefined;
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
	for (const segment of splitPipeline(stripHeredocs(command))) {
		if (segment.piped) return "a pipe";
		const { words, redirectsToFile } = parseSegment(segment.text);
		if (words.length === 0) continue;
		if (redirectsToFile) return "a redirect to a file";
		const problem = issueCommandProblem(words);
		if (problem) return problem;
	}
	return undefined;
}
