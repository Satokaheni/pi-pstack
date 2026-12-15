import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, type Stats, writeFileSync } from "node:fs";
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
		const keep = (chunk: string) => {
			out = (out + chunk).slice(-OUTPUT_TAIL_CHARS);
		};
		const child = spawn(file, args, { timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.setEncoding("utf8").on("data", keep);
		child.stderr.setEncoding("utf8").on("data", keep);
		child.on("error", () => done({ code: null, stdout: out }));
		child.on("close", (code) => done({ code, stdout: out }));
	});

export function piVersion(): string {
	return VERSION;
}

// Inside pi-pstack's own git work tree only tracked files go in, so a stray untracked file (an .env, say) never reaches
// the image. Local reads only, with no fsmonitor.
function trackedFiles(pkgDir: string): string[] | undefined {
	const git = (args: string[]) =>
		execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: pkgDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	try {
		if (canonical(git(["rev-parse", "--show-toplevel"]).trim()) !== canonical(pkgDir)) return undefined;
		return git(["ls-files", "-z"]).split("\0").filter(Boolean);
	} catch {
		return undefined;
	}
}

function walkedFiles(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (LEFT_OUT.has(entry.name)) return [];
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		return entry.isDirectory() ? walkedFiles(join(dir, entry.name), rel) : [rel];
	});
}

// The package files that go into the context, by their path in it. Regular files only: a link would point outside the
// context, or at the host.
function packageFiles(pkgDir: string): { parts: string[]; from: string }[] {
	const files: { parts: string[]; from: string }[] = [];
	for (const rel of trackedFiles(pkgDir) ?? walkedFiles(pkgDir)) {
		const parts = rel.split("/");
		if (parts.some((part) => LEFT_OUT.has(part))) continue;
		const from = join(pkgDir, ...parts);
		let stat: Stats;
		try {
			stat = lstatSync(from);
		} catch {
			continue;
		}
		if (stat.isFile()) files.push({ parts, from });
	}
	return files;
}

function copyPackage(pkgDir: string, to: string): void {
	for (const { parts, from } of packageFiles(pkgDir)) {
		mkdirSync(join(to, ...parts.slice(0, -1)), { recursive: true });
		copyFileSync(from, join(to, ...parts));
	}
}

function filesUnder(dir: string, prefix = ""): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		return entry.isDirectory() ? filesUnder(join(dir, entry.name), rel) : [rel];
	});
}

// Code-unit order and forward slashes, so the same context hashes the same on every machine.
function hashFiles(files: { rel: string; bytes: () => Buffer }[], base: string | undefined): string {
	const hash = createHash("sha256");
	for (const { rel, bytes } of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
		const content = bytes();
		hash.update(`${rel}\0${content.length}\0`);
		hash.update(content);
	}
	// The base is a build argument, not a file, but a different base is a different image.
	hash.update(`base\0${base ?? ""}`);
	return hash.digest("hex").slice(0, 12);
}

function contextHash(dir: string, base: string | undefined): string {
	return hashFiles(filesUnder(dir).map((rel) => ({ rel, bytes: () => readFileSync(join(dir, ...rel.split("/"))) })), base);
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

// pi-pstack itself is installed from /opt/pstack, whatever source the settings name it by: a local path to pkgDir, or
// any source whose last segment, less a scheme, .git and @version, is pi-pstack.
function isPstack(source: string, pkgDir: string, settingsDir: string): boolean {
	if (canonical(isAbsolute(source) ? source : resolve(settingsDir, source)) === canonical(pkgDir)) return true;
	const last = source
		.replace(/^(npm|git):/i, "")
		.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
		.replace(/[?#].*$/, "")
		.split(/[\\/:]/)
		.filter(Boolean)
		.at(-1);
	return last?.replace(/(.)@.*$/, "$1").replace(/\.git$/i, "") === "pi-pstack";
}

// The Containerfile for these inputs: the template with Pi's version and the npm packages pinned. `skipped`: the packages
// the image leaves out.
function containerfileFor(inputs: ImageInputs): { containerfile: string; skipped: string[] } {
	const installs: string[] = [];
	const skipped: string[] = [];
	for (const source of inputs.packages) {
		if (isPstack(source, inputs.pkgDir, inputs.settingsDir)) continue;
		if (source.startsWith("npm:")) installs.push(execForm(["pi", "install", source]));
		else skipped.push(source);
	}
	const template = readFileSync(join(inputs.pkgDir, "sandbox", "Containerfile"), "utf8");
	const containerfile = template.replaceAll("{{PI_VERSION}}", () => inputs.piVersion).replaceAll("{{PI_PACKAGES}}", () => installs.join("\n"));
	return { containerfile, skipped };
}

/**
 * The tag buildContext would give these inputs, hashed from the files where they are: nothing is copied or written. A
 * running container whose image has another tag runs an older pstack, Pi or package pin.
 */
export function imageTag(inputs: ImageInputs): string {
	const { containerfile } = containerfileFor(inputs);
	const files = packageFiles(inputs.pkgDir).map(({ parts, from }) => ({ rel: ["pstack", ...parts].join("/"), bytes: () => readFileSync(from) }));
	files.push({ rel: "Containerfile", bytes: () => Buffer.from(containerfile, "utf8") });
	return `pstack-agent:${hashFiles(files, inputs.base)}`;
}

export function buildContext(home: string, inputs: ImageInputs): { dir: string; tag: string; skipped: string[] } {
	const { containerfile, skipped } = containerfileFor(inputs);

	// Each context is written to a fresh folder and renamed to its tag's name, so concurrent sessions never share a
	// half-written folder and a tag always names the folder that was built. Older folders are left in place.
	const pstackDir = join(home, ".pi", "agent", "pstack");
	mkdirSync(pstackDir, { recursive: true });
	const tmp = mkdtempSync(join(pstackDir, "image-tmp-"));
	try {
		copyPackage(inputs.pkgDir, join(tmp, "pstack"));
		writeFileSync(join(tmp, "Containerfile"), containerfile);
		const hash = contextHash(tmp, inputs.base);
		const dir = join(pstackDir, `image-${hash}`);
		if (!existsSync(dir)) {
			try {
				renameSync(tmp, dir);
			} catch (error) {
				if (!existsSync(dir)) throw error;
			}
		}
		return { dir, tag: `pstack-agent:${hash}`, skipped };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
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
		throw new Error(`${engine} build of ${ctx.tag} ${how}:\n${lastLines(`${built.stdout}${built.stderr ?? ""}`, ERROR_LINES)}`);
	}
}
