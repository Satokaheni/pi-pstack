// The main session's bash, read, grep, find and ls while it orchestrates in a container: every file they touch is read in
// the container, so the orchestrator model never sees a host file outside the checkout (~/.claude/.env, say).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	type BashOperations,
	DEFAULT_MAX_BYTES,
	detectSupportedImageMimeTypeFromFile,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	type ToolDefinition,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import type { ContainerSandbox } from "./container.ts";
import { MAX_EXEC_OUTPUT } from "./engine.ts";
import { pathUnder } from "./sandbox.ts";

/** The container's own folders: a path the model gives under one of them passes through unchanged. */
const MOUNTS = ["/work", "/src"];
/** The largest file read can bring out: the engine's stdout keeps MAX_EXEC_OUTPUT characters, and base64 makes 3 bytes 4. */
const MAX_READ_BYTES = Math.floor((MAX_EXEC_OUTPUT * 3) / 4);
/** How many bytes Pi's image check looks at. */
const IMAGE_SNIFF_BYTES = 4100;
// The built-in grep's defaults; truncateLine cuts at GREP_MAX_LINE_LENGTH.
const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0] ?? "";

/**
 * The container path for a path a tool resolved on the host (against its cwd, ~ expanded): the checkout maps to /src.
 * /work/... and /src/... pass through, as does what a Windows host makes of them (C:\work\...). Anything else throws
 * "<path> is outside the sandbox".
 */
export function containerPath(s: ContainerSandbox, hostPath: string): string {
	try {
		return s.toSandboxPath(hostPath);
	} catch (outside) {
		for (const mount of MOUNTS) {
			const found = pathUnder(path.resolve(mount), mount, hostPath);
			if (found !== undefined) return found;
		}
		throw outside;
	}
}

/** Where bash starts: the session's folder in the checkout, else the checkout itself. */
function workDir(s: ContainerSandbox, cwd: string): string {
	try {
		return s.toSandboxPath(cwd);
	} catch {
		return "/src";
	}
}

/** A path the model gave, as Pi's own tools resolve it: a leading @ dropped, ~ expanded, relative to the tool's cwd. */
function resolveToolPath(given: string, cwd: string): string {
	const bare = given.replace(UNICODE_SPACES, " ").replace(/^@/, "");
	const expanded = bare === "~" || /^~[\\/]/.test(bare) ? path.join(homedir(), bare.slice(1)) : bare;
	return path.resolve(cwd, expanded);
}

/** bash -c in the container, through run-agent.sh; an abort or the timeout stops its whole process group there. */
export function bashOperations(s: ContainerSandbox): BashOperations {
	return {
		// The host environment Pi offers is left out: stream() passes only the PSTACK_ names.
		exec: async (command, cwd, { onData, signal, timeout }) => {
			if (signal?.aborted) throw new Error("aborted");
			const timeoutMs = timeout !== undefined && timeout > 0 ? Math.min(timeout * 1000, 2_147_483_647) : undefined;
			const result = await s.stream(["bash", "-c", command], workDir(s, cwd), { onData, signal, timeoutMs });
			// The messages Pi's bash tool turns into "Command timed out" and "Command aborted".
			if (result.timedOut) throw new Error(`timeout:${timeout}`);
			if (result.aborted) throw new Error("aborted");
			return { exitCode: result.code };
		},
	};
}

/** A file's bytes, as base64 through the engine's stdout, so images and binary files arrive intact. */
async function readBytes(s: ContainerSandbox, hostPath: string): Promise<Buffer> {
	const out = await s.exec(["base64", "-w0", "--", containerPath(s, hostPath)]);
	if (out.code !== 0) throw new Error(`Could not read ${hostPath}: ${firstLine(out.stderr) || `exit ${out.code ?? "none"}`}`);
	if (out.stdout.length >= MAX_EXEC_OUTPUT) throw new Error(`${hostPath} is over ${formatSize(MAX_READ_BYTES)}, more than read can bring out of the container. Use bash with sed or head.`);
	return Buffer.from(out.stdout.trim(), "base64");
}

/** Pi's own image check, on the file's first bytes in a private temp file: the check reads from a path only. */
async function imageType(data: Buffer): Promise<string | null | undefined> {
	const dir = mkdtempSync(path.join(tmpdir(), "pstack-sniff-"));
	try {
		const file = path.join(dir, "head");
		writeFileSync(file, data.subarray(0, IMAGE_SNIFF_BYTES), { mode: 0o600 });
		return await detectSupportedImageMimeTypeFromFile(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Made per tool call: the image check and the read share one copy of the file. */
export function readOperations(s: ContainerSandbox): ReadOperations {
	const fetched = new Map<string, Promise<Buffer>>();
	const bytes = (hostPath: string): Promise<Buffer> => {
		let found = fetched.get(hostPath);
		if (!found) {
			found = readBytes(s, hostPath);
			fetched.set(hostPath, found);
		}
		return found;
	};
	return {
		access: async (hostPath) => {
			const out = await s.exec(["test", "-r", containerPath(s, hostPath)]);
			if (out.code !== 0) throw new Error(`File not found or not readable: ${hostPath}`);
		},
		readFile: bytes,
		detectImageMimeType: async (hostPath) => imageType(await bytes(hostPath)),
	};
}

interface Listing {
	exists: boolean;
	dir?: boolean;
	/** Each entry's name and whether it is a folder; null when it cannot be stat'ed, as a broken link. */
	entries?: [string, boolean | null][];
	readError?: string;
}

/** One reply per listed folder: whether it exists, whether it is a folder, and its entries with their kinds. */
const LS_SCRIPT = `const fs = require("fs"), path = require("path");
const p = process.argv[1];
let r;
try { r = { exists: true, dir: fs.statSync(p).isDirectory() }; } catch { r = { exists: false }; }
if (r.dir) {
	try {
		r.entries = fs.readdirSync(p).map((n) => { try { return [n, fs.statSync(path.join(p, n)).isDirectory()]; } catch { return [n, null]; } });
	} catch (e) { r.readError = e.message; }
}
process.stdout.write(JSON.stringify(r));`;

/** Made per tool call: one exec lists the folder, and Pi's per-entry stats are answered from it. */
export function lsOperations(s: ContainerSandbox): LsOperations {
	const listings = new Map<string, Promise<Listing>>();
	const kinds = new Map<string, boolean | null>();
	const fetch = async (hostPath: string): Promise<Listing> => {
		const out = await s.exec(["node", "-e", LS_SCRIPT, "--", containerPath(s, hostPath)]);
		let listing: Listing;
		try {
			if (out.code !== 0) throw new Error();
			listing = JSON.parse(out.stdout);
		} catch {
			throw new Error(`Could not list ${hostPath}: ${firstLine(out.stderr) || `exit ${out.code ?? "none"}`}`);
		}
		for (const [name, dir] of listing.entries ?? []) kinds.set(path.join(hostPath, name), dir);
		return listing;
	};
	const list = (hostPath: string): Promise<Listing> => {
		let found = listings.get(hostPath);
		if (!found) {
			found = fetch(hostPath);
			listings.set(hostPath, found);
		}
		return found;
	};
	return {
		exists: async (hostPath) => (await list(hostPath)).exists,
		stat: async (hostPath) => {
			const known = kinds.get(hostPath);
			if (known === null) throw new Error(`Cannot stat ${hostPath}`);
			if (known !== undefined) return { isDirectory: () => known };
			const listing = await list(hostPath);
			if (!listing.exists) throw new Error(`Path not found: ${hostPath}`);
			return { isDirectory: () => listing.dir === true };
		},
		readdir: async (hostPath) => {
			const listing = await list(hostPath);
			if (listing.readError) throw new Error(listing.readError);
			return (listing.entries ?? []).map(([name]) => name);
		},
	};
}

/** rg --files in the search folder, matched by the model's glob as the built-in find does; Pi applies the limit it asks for. */
export function findOperations(s: ContainerSandbox): FindOperations {
	return {
		exists: async (hostPath) => (await s.exec(["test", "-e", containerPath(s, hostPath)])).code === 0,
		glob: async (pattern, cwd, { ignore, limit }) => {
			// rg's paths never start with ./, so ./src/*.ts would find nothing.
			const glob = pattern.replace(/^(?:\.\/)+/, "");
			const args = ["rg", "--files", "--no-config", "--hidden", "--color=never"];
			// fd's smart case, as the built-in find: an all-lowercase pattern matches either case.
			if (glob === glob.toLowerCase()) args.push("--glob-case-insensitive");
			// Each glob as -g's value, and -- before the folder, so nothing the model wrote reads as an rg flag.
			args.push("-g", glob, ...ignore.flatMap((g) => ["-g", `!${g}`]), "--", ".");
			const out = await s.exec(args, containerPath(s, cwd));
			const files = out.stdout
				.split("\n")
				.map((line) => line.replace(/\r$/, "").replace(/^\.\//, ""))
				.filter(Boolean);
			// rg exits 1 when it lists nothing; 2 is an error, unless it listed files around it.
			if (files.length === 0 && out.code !== 0 && out.code !== 1) throw new Error(firstLine(out.stderr) || `rg exited with code ${out.code ?? "none"}`);
			return files.slice(0, limit);
		},
	};
}

/** A ripgrep JSON text field: non-UTF-8 data comes base64-encoded in `bytes`. */
function rgText(data: { text?: unknown; bytes?: unknown } | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

/** grep's execute: runs rg in the container with the tool's flags and returns rg's text output, truncated as the built-in does. */
export function containerGrep(s: ContainerSandbox): ToolDefinition["execute"] {
	return async (_toolCallId, params, signal, _onUpdate, ctx) => {
		const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = params as GrepToolInput;
		if (signal?.aborted) throw new Error("Operation aborted");
		const hostPath = resolveToolPath(searchDir || ".", ctx.cwd);
		const searchPath = containerPath(s, hostPath);
		const kind = await s.exec(["stat", "-L", "-c", "%F", "--", searchPath]);
		if (kind.code !== 0) throw new Error(`Path not found: ${hostPath}`);
		const isDirectory = kind.stdout.trim() === "directory";
		const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
		const effectiveLimit = Math.max(1, Math.floor(limit ?? GREP_DEFAULT_LIMIT));

		const args = ["rg", "--no-config", "--json", "--line-number", "--color=never", "--hidden"];
		if (ignoreCase) args.push("--ignore-case");
		if (literal) args.push("--fixed-strings");
		if (glob) args.push("-g", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
		if (contextValue > 0) args.push("--context", String(contextValue));
		// -e carries the pattern and -- comes before the path, so neither can add an rg flag (--pre runs a program).
		// rg roots its globs at its cwd, so a folder is searched as "." from inside it.
		args.push("-e", pattern, "--", isDirectory ? "." : searchPath);

		const formatPath = (filePath: string): string => {
			if (isDirectory) {
				const relative = path.posix.relative(searchPath, path.posix.resolve(searchPath, filePath));
				if (relative && !relative.startsWith("..")) return relative;
			}
			return path.posix.basename(filePath);
		};
		const outputLines: string[] = [];
		let outputBytes = 0;
		let outputLineCount = 0;
		let matchCount = 0;
		let matchLimitReached = false;
		let linesTruncated = false;
		let lastFile: string | undefined;
		// Set at the last allowed match: rg still sends its trailing context, and only one more match proves the limit cut.
		let limitHit = false;
		let trailingContextEnd = 0;
		let done = false;
		const stop = new AbortController();
		const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
			lastFile = filePath;
			const { text, wasTruncated } = truncateLine(lineText.replace(/\r?\n?$/, ""));
			if (wasTruncated) linesTruncated = true;
			const line = isMatch ? `${formatPath(filePath)}:${lineNumber}: ${text}` : `${formatPath(filePath)}-${lineNumber}- ${text}`;
			// Past the byte cap a line is counted, not kept: truncateHead drops it anyway.
			if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
			outputBytes += Buffer.byteLength(line, "utf-8") + 1;
			outputLineCount++;
		};
		const onLine = (line: string) => {
			if (done || !line.trim()) return;
			let event: { type?: string; data?: { path?: { text?: unknown; bytes?: unknown }; line_number?: unknown; lines?: { text?: unknown; bytes?: unknown } } };
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			const isMatch = event.type === "match";
			if (!isMatch && event.type !== "context") return;
			const filePath = rgText(event.data?.path);
			const lineNumber = event.data?.line_number;
			if (!filePath || typeof lineNumber !== "number") return;
			const lineText = rgText(event.data?.lines);
			if (!limitHit) {
				pushLine(filePath, lineNumber, lineText, isMatch);
				if (!isMatch) return;
				matchCount++;
				if (matchCount >= effectiveLimit) {
					limitHit = true;
					trailingContextEnd = lineNumber + contextValue;
				}
				return;
			}
			const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
			if (inWindow) pushLine(filePath, lineNumber, lineText, false);
			if (isMatch) matchLimitReached = true;
			if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) {
				done = true;
				stop.abort();
			}
		};
		const decoder = new StringDecoder("utf8");
		let carry = "";
		const onData = (data: Buffer) => {
			const lines = (carry + decoder.write(data)).split("\n");
			carry = lines.pop() ?? "";
			for (const line of lines) onLine(line);
		};
		let stderr = "";
		const onAbort = () => stop.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		let code: number | null;
		try {
			({ code } = await s.stream(args, isDirectory ? searchPath : "/", { onData, onStderr: (data) => (stderr += data.toString()), signal: stop.signal }));
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		if (signal?.aborted) throw new Error("Operation aborted");
		onLine(carry + decoder.end());
		if (!done && code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code ?? "none"}`);
		if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

		const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
		truncation.totalLines = outputLineCount;
		truncation.totalBytes = outputBytes - 1;
		let output = truncation.content;
		const details: GrepToolDetails = {};
		const notices: string[] = [];
		if (matchLimitReached) {
			notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
			details.matchLimitReached = effectiveLimit;
		}
		if (truncation.truncated) {
			notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
			details.truncation = truncation;
		}
		if (linesTruncated) {
			notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
			details.linesTruncated = true;
		}
		if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
		return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
	};
}
