#!/usr/bin/env node
// export-files.mjs [--max-total <bytes>] <root> <relpath...>: prints { files: { path, base64 }[], skipped: { path, why }[] } as JSON.
// --max-total lowers the total cap, so the caller's output limit holds the listing; files past it are skipped, as over any cap.
// Model-written trees reach the host only through this, so it exports regular files and never follows a link.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const MIB = 1024 * 1024;
export const CAPS = { file: 10 * MIB, total: 50 * MIB };
const CHUNK = 64 * 1024;
const WIN_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Why one path component cannot be exported as-is, or undefined. The host may be Windows, so its rules apply. */
export function nameProblem(name) {
	if (name === "" || name === "." || name === "..") return "empty, . or .. name";
	if (/[\\:]/.test(name)) return "name with \\ or :";
	if (/[\u0000-\u001f\u007f]/.test(name)) return "name with a control character";
	if (/[<>"|?*]/.test(name)) return "name with a character Windows cannot hold";
	if (/[. ]$/.test(name)) return "name ending in a dot or space";
	if (WIN_RESERVED.test(name.split(".")[0].trimEnd())) return "Windows device name";
	return undefined;
}

/** Why an output path is unsafe to write under the host's epic folder on any host, or undefined. */
export function pathProblem(path) {
	if (path === "") return "empty path";
	if (isAbsolute(path) || win32.isAbsolute(path)) return "absolute path";
	const parts = path.split(/[\\/]/);
	if (parts.includes("..")) return "path with ..";
	for (const part of parts) {
		const why = nameProblem(part);
		if (why) return why;
	}
	return undefined;
}

const sizeText = (bytes) => (bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${bytes} bytes`);

function lstatOrUndefined(path) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

export function exportFiles(root, wanted, caps = CAPS) {
	const files = [];
	const skipped = [];
	let total = 0;
	const skip = (path, why) => skipped.push({ path, why });

	// No following a link, and no blocking on a FIFO swapped in after the lstat; then the open file must be the one checked.
	function readRegular(full, seen, limit) {
		const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const now = fstatSync(fd);
			if (!now.isFile() || now.dev !== seen.dev || now.ino !== seen.ino) return { why: "changed while reading" };
			// Bounded by bytes actually read, so a file that grows after the stat still cannot pass the caps.
			const chunks = [];
			let read = 0;
			for (;;) {
				const chunk = Buffer.allocUnsafe(CHUNK);
				const n = readSync(fd, chunk, 0, CHUNK, null);
				if (n === 0) break;
				chunks.push(chunk.subarray(0, n));
				read += n;
				if (read > limit) return { over: true };
			}
			return { bytes: Buffer.concat(chunks, read) };
		} finally {
			closeSync(fd);
		}
	}

	function exportFile(rel, full, stat) {
		if (stat.nlink > 1) return skip(rel, "hard link");
		if (stat.size > caps.file) return skip(rel, `over ${sizeText(caps.file)}`);
		if (total + stat.size > caps.total) return skip(rel, `over ${sizeText(caps.total)} in total`);
		let got;
		try {
			got = readRegular(full, stat, Math.min(caps.file, caps.total - total));
		} catch (error) {
			return skip(rel, `unreadable: ${error.code ?? error.message}`);
		}
		if (got.why) return skip(rel, got.why);
		if (got.over) return skip(rel, total > caps.total - caps.file ? `over ${sizeText(caps.total)} in total` : `over ${sizeText(caps.file)}`);
		total += got.bytes.length;
		files.push({ path: rel, base64: got.bytes.toString("base64") });
	}

	function exportEntry(rel, full, stat) {
		if (stat.isSymbolicLink()) return skip(rel, "symlink");
		if (stat.isFile()) return exportFile(rel, full, stat);
		if (!stat.isDirectory()) return skip(rel, "not a regular file");
		let names;
		try {
			names = readdirSync(full).sort();
		} catch (error) {
			return skip(rel, `unreadable: ${error.code ?? error.message}`);
		}
		for (const name of names) {
			const childRel = rel ? `${rel}/${name}` : name;
			// A Linux name can hold \ or : and would become a different path on a Windows host.
			const why = nameProblem(name) ?? pathProblem(childRel);
			if (why) {
				skip(childRel, why);
				continue;
			}
			const child = join(full, name);
			const childStat = lstatOrUndefined(child);
			if (childStat) exportEntry(childRel, child, childStat);
			else skip(childRel, "unreadable");
		}
	}

	const rootStat = lstatOrUndefined(root);
	for (const rel of wanted) {
		if (!rootStat?.isDirectory()) {
			skip(rel, "root missing");
			continue;
		}
		if (isAbsolute(rel) || win32.isAbsolute(rel)) {
			skip(rel, "absolute path");
			continue;
		}
		const parts = rel.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
		if (parts.includes("..")) {
			skip(rel, "path with ..");
			continue;
		}
		const nameWhy = parts.map(nameProblem).find(Boolean);
		if (nameWhy) {
			skip(rel, nameWhy);
			continue;
		}
		// Every component is checked, so a linked folder on the way cannot lead outside root.
		let full = root;
		let stat = rootStat;
		let why;
		for (const [i, part] of parts.entries()) {
			full = join(full, part);
			stat = lstatOrUndefined(full);
			if (!stat) why = "missing";
			else if (stat.isSymbolicLink()) why = "symlink";
			else if (i < parts.length - 1 && !stat.isDirectory()) why = "missing";
			if (why) break;
		}
		if (why) skip(rel, why);
		else exportEntry(parts.join("/"), full, stat);
	}
	return { files, skipped };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	let args = process.argv.slice(2);
	let caps = CAPS;
	if (args[0] === "--max-total") {
		const total = Number(args[1]);
		if (!Number.isSafeInteger(total) || total < 0) {
			process.stderr.write("export-files.mjs: --max-total needs a whole number of bytes\n");
			process.exit(2);
		}
		caps = { file: Math.min(CAPS.file, total), total: Math.min(CAPS.total, total) };
		args = args.slice(2);
	}
	const [root, ...wanted] = args;
	if (!root) {
		process.stderr.write("usage: export-files.mjs [--max-total <bytes>] <root> <relpath...>\n");
		process.exit(2);
	}
	process.stdout.write(JSON.stringify(exportFiles(root, wanted, caps)));
}
