#!/usr/bin/env node
// export-files.mjs <root> <relpath...>: prints { files: { path, base64 }[], skipped: { path, why }[] } as JSON.
// Model-written trees reach the host only through this, so it exports regular files and never follows a link.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";

const FILE_CAP = 10 * 1024 * 1024;
const TOTAL_CAP = 50 * 1024 * 1024;

const [root, ...wanted] = process.argv.slice(2);
if (!root) {
	process.stderr.write("usage: export-files.mjs <root> <relpath...>\n");
	process.exit(2);
}

const files = [];
const skipped = [];
let total = 0;
const skip = (path, why) => skipped.push({ path, why });

function lstatOrUndefined(path) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

// O_NOFOLLOW (where the platform has it) and the inode check close the gap between lstat and open.
function readRegular(full, seen) {
	const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const now = fstatSync(fd);
		if (!now.isFile() || now.ino !== seen.ino || now.size !== seen.size) return undefined;
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

function exportFile(rel, full, stat) {
	if (stat.nlink > 1) return skip(rel, "hard link");
	if (stat.size > FILE_CAP) return skip(rel, "over 10 MiB");
	if (total + stat.size > TOTAL_CAP) return skip(rel, "over 50 MiB in total");
	let bytes;
	try {
		bytes = readRegular(full, stat);
	} catch (error) {
		return skip(rel, `unreadable: ${error.code ?? error.message}`);
	}
	if (!bytes) return skip(rel, "changed while reading");
	total += bytes.length;
	files.push({ path: rel, base64: bytes.toString("base64") });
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
		const child = join(full, name);
		const childStat = lstatOrUndefined(child);
		if (childStat) exportEntry(rel ? `${rel}/${name}` : name, child, childStat);
	}
}

for (const rel of wanted) {
	if (isAbsolute(rel) || win32.isAbsolute(rel)) {
		skip(rel, "absolute path");
		continue;
	}
	const parts = rel.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
	if (parts.includes("..")) {
		skip(rel, "path with ..");
		continue;
	}
	// Every component is checked, so a linked folder on the way cannot lead outside root.
	let full = root;
	let stat;
	let why;
	for (const [i, part] of parts.entries()) {
		full = join(full, part);
		stat = lstatOrUndefined(full);
		if (!stat) why = "missing";
		else if (stat.isSymbolicLink()) why = "symlink";
		else if (i < parts.length - 1 && !stat.isDirectory()) why = "missing";
		if (why) break;
	}
	if (why) {
		skip(rel, why);
		continue;
	}
	exportEntry(parts.join("/"), full, stat ?? lstatSync(root));
}

process.stdout.write(JSON.stringify({ files, skipped }));
