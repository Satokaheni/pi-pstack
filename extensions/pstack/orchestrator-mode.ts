/** The tools a session in orchestrator mode (or a read-only helper) keeps. bash keeps the write guard. */
export const ORCHESTRATOR_TOOLS = ["read", "grep", "find", "ls", "bash", "task", "task_control", "epic", "todo", "ask_user"] as const;

/** True when a restricted session may not run this tool call: a tool outside `allowed`, or bash that writes. */
export function toolBlocked(toolName: string, command: string | undefined, allowed: ReadonlySet<string>): boolean {
	if (!allowed.has(toolName)) return true;
	return toolName === "bash" && isWriteCommand(command ?? "");
}

const SIMPLE_WRITERS = new Set(["tee", "rm", "rmdir", "mv", "cp", "mkdir", "touch", "chmod", "chown", "ln", "npx", "bunx"]);
const GIT_WRITES = new Set(["add", "commit", "checkout", "switch", "reset", "restore", "apply", "stash", "merge", "rebase", "push", "cherry-pick", "am", "rm", "clean", "pull", "mv", "revert", "worktree"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_WRITES = new Set(["install", "add", "remove", "i", "uninstall", "ci", "update", "exec"]);
const SCRIPT_RUNNERS = new Set(["python", "python3", "py", "node"]);
const WRAPPERS = new Set(["sudo", "env", "command", "nohup", "time", "exec"]);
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
	const segments: string[] = [];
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
			if (c === "&" || (c === "|" && command[i + 1] === "|")) i++;
			segments.push(current);
			current = "";
		} else {
			current += c;
		}
	}
	segments.push(current);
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

/** The command and its arguments, past variable assignments, wrappers (sudo, env) and compound keywords. */
function commandWords(segmentWords: string[]): { cmd: string; args: string[] } | undefined {
	const words = [...segmentWords];
	for (;;) {
		if (words.length > 0) words[0] = words[0].replace(/^[({]+(?=.)/, "");
		const first = words[0];
		if (first === undefined) break;
		if (/^[A-Za-z_]\w*=/.test(first) || WRAPPERS.has(baseName(first)) || COMPOUND_KEYWORDS.has(first)) words.shift();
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
		const sub = firstPositional(args, ["-C", "-c"]);
		return sub !== undefined && GIT_WRITES.has(sub);
	}
	if (PACKAGE_MANAGERS.has(cmd)) {
		const sub = firstPositional(args);
		return sub !== undefined && PACKAGE_WRITES.has(sub);
	}
	if (cmd === "pip" || cmd === "pip3") return firstPositional(args) === "install";
	if (SCRIPT_RUNNERS.has(cmd)) {
		if (args[0] === "-m" && args[1] === "pip") return args[2] === "install";
		const flag = args.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-p");
		return flag >= 0 && /write/i.test(args.slice(flag + 1).join(" "));
	}
	return false;
}

/** True when the shell command may change files. Errs toward true when unsure. */
export function isWriteCommand(command: string): boolean {
	return (
		splitSegments(command).some((text) => segmentWrites(parseSegment(text))) || substitutions(command).some(isWriteCommand)
	);
}

const GH_VALUE_OPTIONS = ["-R", "--repo", "--hostname"];
const GH_API_PATH = /\/(merge|merges)(\/|$|\?)|\/git\/refs(\/|$|\?)/;

/** gh pr merge, gh pr close --delete-branch, and gh api calls that delete or merge. */
function ghForbidden(args: string[]): string | undefined {
	const positional = args.filter((a, i) => !a.startsWith("-") && !GH_VALUE_OPTIONS.includes(args[i - 1] ?? ""));
	const [group, sub] = positional;
	if (group === "pr" && sub === "merge") return "gh pr merge";
	if (group === "pr" && sub === "close" && args.some((a) => a === "--delete-branch" || a === "-d")) return "gh pr close --delete-branch";
	if (group !== "api") return undefined;
	const method = args.flatMap((a, i) => {
		if (a === "-X" || a === "--method") return [args[i + 1] ?? ""];
		const joined = /^(?:-X|--method=)(.+)$/.exec(a);
		return joined ? [joined[1]] : [];
	});
	if (method.some((m) => m.toUpperCase() === "DELETE")) return "gh api DELETE";
	if (positional.slice(1).some((p) => GH_API_PATH.test(`/${p.replace(/^\/+/, "")}`))) return "gh api on a merge or git refs path";
	return undefined;
}

/** git push that deletes a remote branch (--delete, -d, a :branch refspec) or mirrors. */
function gitForbidden(args: string[]): string | undefined {
	const sub = firstPositional(args, ["-C", "-c"]);
	if (sub !== "push") return undefined;
	const rest = args.slice(args.indexOf(sub) + 1);
	if (rest.includes("--mirror")) return "git push --mirror";
	if (rest.some((a) => a === "--delete" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a))) return "git push --delete";
	if (rest.some((a) => /^\+?:/.test(a))) return "git push :branch";
	return undefined;
}

function segmentForbidden(words: string[]): string | undefined {
	const found = commandWords(words);
	if (!found) return undefined;
	const { cmd, args } = found;
	if (cmd === "gh") return ghForbidden(args);
	if (cmd === "git") return gitForbidden(args);
	if (cmd === "eval") return isForbiddenRemote(args.join(" "));
	if (cmd === "xargs") return segmentForbidden(xargsCommand(args));
	if (SHELLS.has(cmd)) {
		const flag = args.findIndex((a) => SHELL_BODY_FLAGS.has(a.toLowerCase()));
		return flag >= 0 ? isForbiddenRemote(args.slice(flag + 1).join(" ")) : undefined;
	}
	return undefined;
}

/**
 * What in the command would merge a pull request or delete a remote branch, if anything.
 * pstack blocks these in every session, in any mode: the user merges and deletes.
 */
export function isForbiddenRemote(command: string): string | undefined {
	for (const text of splitSegments(command)) {
		const found = segmentForbidden(parseSegment(text).words);
		if (found) return found;
	}
	for (const body of substitutions(command)) {
		const found = isForbiddenRemote(body);
		if (found) return found;
	}
	return undefined;
}
