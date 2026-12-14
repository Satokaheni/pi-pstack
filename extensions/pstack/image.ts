import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { Engine, ExecLike } from "./engine.ts";

export interface ImageInputs {
	piVersion: string;
	/** The raw `packages` strings from ~/.pi/agent/settings.json. */
	packages: string[];
	pkgDir: string;
	/** The folder holding that settings.json: Pi resolves relative local packages from it. */
	settingsDir: string;
	base?: string;
}

// Never part of the package: dependencies, git data, and tool or run state that changes on its own.
const LEFT_OUT = new Set(["node_modules", ".git", ".superpowers", ".codegraph", ".pi"]);
const INSPECT_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_TAIL_CHARS = 64 * 1024;
const ERROR_LINES = 30;

// Builds report progress on stderr, so the default runner keeps the tail of both streams. Never rejects.
const defaultExec: ExecLike = (file, args, timeoutMs) =>
	new Promise((done) => {
		let out = "";
		const keep = (chunk: Buffer) => {
			out = (out + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS);
		};
		const child = spawn(file, args, { timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		child.on("error", () => done({ code: null, stdout: out }));
		child.on("close", (code) => done({ code, stdout: out }));
	});

export function piVersion(): string {
	return VERSION;
}

function copyTree(from: string, to: string): void {
	mkdirSync(to, { recursive: true });
	for (const entry of readdirSync(from, { withFileTypes: true })) {
		if (LEFT_OUT.has(entry.name)) continue;
		// Links are left out: they would point outside the context, or at the host.
		if (entry.isDirectory()) copyTree(join(from, entry.name), join(to, entry.name));
		else if (entry.isFile()) copyFileSync(join(from, entry.name), join(to, entry.name));
	}
}

function filesUnder(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		return entry.isDirectory() ? filesUnder(join(dir, entry.name), rel) : [rel];
	});
}

// Code-unit order and forward slashes, so the same context hashes the same on every machine.
function contextHash(dir: string, base: string | undefined): string {
	const hash = createHash("sha256");
	const paths = filesUnder(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	for (const rel of paths) {
		const bytes = readFileSync(join(dir, ...rel.split("/")));
		hash.update(`${rel}\0${bytes.length}\0`);
		hash.update(bytes);
	}
	// The base is a build argument, not a file, but a different base is a different image.
	hash.update(`base\0${base ?? ""}`);
	return hash.digest("hex").slice(0, 12);
}

function canonical(path: string): string {
	let real: string;
	try {
		real = realpathSync.native(path);
	} catch {
		real = resolve(path);
	}
	return process.platform === "win32" ? real.toLowerCase() : real;
}

const execForm = (args: string[]): string => `RUN [${args.map((a) => JSON.stringify(a)).join(", ")}]`;

export function buildContext(home: string, inputs: ImageInputs): { dir: string; tag: string; skipped: string[] } {
	const dir = join(home, ".pi", "agent", "pstack", "image");
	rmSync(dir, { recursive: true, force: true });
	copyTree(inputs.pkgDir, join(dir, "pstack"));

	const installs: string[] = [];
	const skipped: string[] = [];
	const self = canonical(inputs.pkgDir);
	for (const source of inputs.packages) {
		if (source.startsWith("npm:")) installs.push(execForm(["pi", "install", source]));
		else if (canonical(isAbsolute(source) ? source : resolve(inputs.settingsDir, source)) === self) continue;
		else skipped.push(source);
	}

	const template = readFileSync(join(inputs.pkgDir, "sandbox", "Containerfile"), "utf8");
	const containerfile = template.replaceAll("{{PI_VERSION}}", inputs.piVersion).replaceAll("{{PI_PACKAGES}}", installs.join("\n"));
	writeFileSync(join(dir, "Containerfile"), containerfile);
	return { dir, tag: `pstack-agent:${contextHash(dir, inputs.base)}`, skipped };
}

function lastLines(text: string, count: number): string {
	return text.trimEnd().split(/\r?\n/).slice(-count).join("\n");
}

export async function ensureImage(
	engine: Engine,
	enginePath: string,
	ctx: { dir: string; tag: string },
	base: string | undefined,
	run: ExecLike = defaultExec,
): Promise<void> {
	if ((await run(enginePath, ["image", "inspect", ctx.tag], INSPECT_TIMEOUT_MS)).code === 0) return;
	const args = ["build", "-t", ctx.tag, ...(base ? ["--build-arg", `BASE=${base}`] : []), "-f", join(ctx.dir, "Containerfile"), ctx.dir];
	const built = await run(enginePath, args, BUILD_TIMEOUT_MS);
	if (built.code !== 0) {
		const how = built.code === null ? "did not finish" : `exited ${built.code}`;
		throw new Error(`${engine} build of ${ctx.tag} ${how}:\n${lastLines(built.stdout, ERROR_LINES)}`);
	}
}
