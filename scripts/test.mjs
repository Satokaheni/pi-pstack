import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function newestPiNodeModules() {
	if (process.env.PI_NODE_MODULES) return process.env.PI_NODE_MODULES;
	const releases = path.join(os.homedir(), ".pi", "agent", "install", "releases");
	if (!fs.existsSync(releases)) return undefined;
	const dirs = fs
		.readdirSync(releases, { withFileTypes: true })
		.filter((d) => d.isDirectory() && fs.existsSync(path.join(releases, d.name, "node_modules")))
		.map((d) => d.name)
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	const newest = dirs.at(-1);
	return newest ? path.join(releases, newest, "node_modules") : undefined;
}

const link = path.join(root, "node_modules");
if (!fs.existsSync(link)) {
	const target = newestPiNodeModules();
	if (!target || !fs.existsSync(target)) {
		console.error("Cannot find Pi's node_modules. Set PI_NODE_MODULES to its path.");
		process.exit(1);
	}
	fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
	console.log(`Linked node_modules -> ${target}`);
}

const result = spawnSync(process.execPath, ["--import", "jiti/register", "--test", "test/*.test.ts"], {
	cwd: root,
	stdio: "inherit",
});
process.exit(result.status ?? 1);
