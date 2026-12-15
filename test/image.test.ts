import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecLike } from "../extensions/pstack/engine.ts";
import { buildContext, ensureImage, imageTag, type ImageInputs, piVersion } from "../extensions/pstack/image.ts";
import { exportFiles as exportWith, nameProblem, pathProblem } from "../sandbox/export-files.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

// A small stand-in for pi-pstack, with the real Containerfile template and the folders the copy must leave out.
function fixture(): { home: string; pkgDir: string; settingsDir: string; inputs: ImageInputs } {
	const root = mkdtempSync(join(tmpdir(), "pstack-image-"));
	const home = join(root, "home");
	const pkgDir = join(root, "Work", "pi-pstack");
	const settingsDir = join(home, ".pi", "agent");
	write(join(pkgDir, "package.json"), '{"name":"pi-pstack"}');
	write(join(pkgDir, "extensions", "pstack", "a.ts"), "export const a = 1;\n");
	mkdirSync(join(pkgDir, "sandbox"), { recursive: true });
	copyFileSync(join(REPO, "sandbox", "Containerfile"), join(pkgDir, "sandbox", "Containerfile"));
	write(join(pkgDir, "node_modules", "dep", "index.js"), "1");
	write(join(pkgDir, ".git", "HEAD"), "ref: refs/heads/main\n");
	write(join(pkgDir, ".superpowers", "notes.md"), "notes");
	mkdirSync(settingsDir, { recursive: true });
	return { home, pkgDir, settingsDir, inputs: { piVersion: "1.2.3", packages: ["npm:pi-tuck@1.18.1"], pkgDir, settingsDir } };
}

test("the image tag changes when any context file changes and not otherwise", () => {
	const { home, pkgDir, inputs } = fixture();
	const first = buildContext(home, inputs);
	assert.match(first.tag, /^pstack-agent:[0-9a-f]{12}$/);
	assert.equal(first.dir, join(home, ".pi", "agent", "pstack", `image-${first.tag.slice("pstack-agent:".length)}`));
	assert.deepEqual(buildContext(home, inputs), first, "a second build reuses the folder");
	assert.ok(existsSync(join(first.dir, "pstack", "extensions", "pstack", "a.ts")));
	for (const left of ["node_modules", ".git", ".superpowers"]) assert.ok(!existsSync(join(first.dir, "pstack", left)), left);

	write(join(pkgDir, "node_modules", "dep", "index.js"), "2");
	write(join(pkgDir, ".git", "HEAD"), "ref: refs/heads/other\n");
	write(join(pkgDir, ".superpowers", "notes.md"), "more notes");
	assert.equal(buildContext(home, inputs).tag, first.tag, "left-out folders do not count");

	write(join(pkgDir, "extensions", "pstack", "a.ts"), "export const a = 2;\n");
	const edited = buildContext(home, inputs).tag;
	assert.notEqual(edited, first.tag);
	write(join(pkgDir, "extensions", "pstack", "a.ts"), "export const a = 1;\n");
	assert.equal(buildContext(home, inputs).tag, first.tag);

	write(join(pkgDir, "extensions", "pstack", "b.ts"), "");
	assert.notEqual(buildContext(home, inputs).tag, first.tag, "a new file counts");
	rmSync(join(pkgDir, "extensions", "pstack", "b.ts"));
	assert.equal(buildContext(home, inputs).tag, first.tag, "a removed file leaves the context too");

	const tags = new Set([
		first.tag,
		buildContext(home, { ...inputs, piVersion: "1.2.4" }).tag,
		buildContext(home, { ...inputs, packages: ["npm:pi-tuck@1.18.2"] }).tag,
		buildContext(home, { ...inputs, base: "python:3.12-slim" }).tag,
	]);
	assert.equal(tags.size, 4, "Pi's pin, the packages and the base each change the tag");
	const folders = readdirSync(join(home, ".pi", "agent", "pstack"));
	assert.ok(folders.every((name) => /^image-[0-9a-f]{12}$/.test(name)), `no half-written folder is left: ${folders}`);
	assert.ok(folders.includes(`image-${[...tags][1].slice("pstack-agent:".length)}`), "each tag has its own folder");
});

test("in a git work tree only tracked files go into the context", () => {
	const { home, pkgDir, inputs } = fixture();
	rmSync(join(pkgDir, ".git"), { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: pkgDir, stdio: "ignore" });
	git("init", "-q");
	git("add", "package.json", "extensions", "sandbox");
	write(join(pkgDir, ".env"), "GH_TOKEN=secret");
	write(join(pkgDir, "scratch.md"), "untracked");
	const ctx = buildContext(home, inputs);
	assert.ok(existsSync(join(ctx.dir, "pstack", "extensions", "pstack", "a.ts")));
	assert.ok(existsSync(join(ctx.dir, "pstack", "sandbox", "Containerfile")));
	assert.ok(!existsSync(join(ctx.dir, "pstack", ".env")));
	assert.ok(!existsSync(join(ctx.dir, "pstack", "scratch.md")));
});

test("imageTag is the tag buildContext gives, and writes nothing", () => {
	const { home, pkgDir, inputs } = fixture();
	const pstackDir = join(home, ".pi", "agent", "pstack");
	const tag = imageTag(inputs);
	assert.match(tag, /^pstack-agent:[0-9a-f]{12}$/);
	assert.ok(!existsSync(pstackDir), "no context folder, no temp folder");
	assert.equal(buildContext(home, inputs).tag, tag);
	assert.equal(imageTag({ ...inputs, base: "node:22" }), buildContext(home, { ...inputs, base: "node:22" }).tag, "the base counts the same way");
	const folders = readdirSync(pstackDir);

	// The pins and the Containerfile change it, as they change the build.
	assert.notEqual(imageTag({ ...inputs, piVersion: "1.2.4" }), tag);
	assert.notEqual(imageTag({ ...inputs, packages: ["npm:pi-tuck@1.18.2"] }), tag);
	write(join(pkgDir, "sandbox", "Containerfile"), `${readFileSync(join(pkgDir, "sandbox", "Containerfile"), "utf8")}\nRUN true\n`);
	const edited = imageTag(inputs);
	assert.notEqual(edited, tag);
	assert.deepEqual(readdirSync(pstackDir), folders, "still nothing written");
	assert.equal(buildContext(home, inputs).tag, edited);

	// Left-out folders do not count here either.
	write(join(pkgDir, "node_modules", "dep", "index.js"), "2");
	assert.equal(imageTag(inputs), edited);
});

test("in a git work tree imageTag counts only tracked files, as buildContext does", () => {
	const { home, pkgDir, inputs } = fixture();
	rmSync(join(pkgDir, ".git"), { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: pkgDir, stdio: "ignore" });
	git("init", "-q");
	git("add", "package.json", "extensions", "sandbox");
	const tag = imageTag(inputs);
	write(join(pkgDir, "scratch.md"), "untracked");
	assert.equal(imageTag(inputs), tag);
	assert.equal(buildContext(home, inputs).tag, tag);
});

test("local packages other than pi-pstack are skipped and reported", () => {
	const { home, pkgDir, settingsDir, inputs } = fixture();
	const other = join(dirname(pkgDir), "agentmemory");
	mkdirSync(other, { recursive: true });
	const packages = [
		relative(settingsDir, pkgDir),
		"npm:pi-tuck@1.18.1",
		other,
		"git:github.com/example/pi-tools@v1",
		"git:github.com/Satokaheni/pi-pstack",
		"npm:pi-pstack@0.15.36",
		"https://github.com/x/pi-pstack.git",
	];
	const ctx = buildContext(home, { ...inputs, packages });
	assert.deepEqual(ctx.skipped, [other, "git:github.com/example/pi-tools@v1"]);
	const containerfile = readFileSync(join(ctx.dir, "Containerfile"), "utf8");
	assert.ok(!containerfile.includes("agentmemory"));
	assert.ok(!containerfile.includes("git:github.com"));
	assert.ok(!containerfile.includes("npm:pi-pstack"), "pi-pstack by any source is not installed twice");
	assert.equal(containerfile.match(/"pi", "install", "\/opt\/pstack"/g)?.length, 1, "pi-pstack is installed once, from /opt/pstack");
});

test("the image's own git config trusts the host's checkout, whoever owns it", () => {
	const text = readFileSync(join(REPO, "sandbox", "Containerfile"), "utf8");
	// In the image's system config: git drops a -c safe.directory for the upload-pack a clone or fetch of /src starts.
	const at = text.search(/^RUN git config --system safe\.directory '\*'$/m);
	assert.ok(at > text.indexOf("apt-get install"), "set once git is installed");
	assert.ok(at < text.search(/^USER 1000:1000$/m), "set while still root");
});

test("the Containerfile pins Pi's version and installs each npm package", () => {
	const { home, inputs } = fixture();
	const ctx = buildContext(home, { ...inputs, packages: ["npm:pi-tuck@1.18.1", "npm:@henryqw/pi-codegraph@0.10.0"] });
	const text = readFileSync(join(ctx.dir, "Containerfile"), "utf8");
	assert.match(text, /^ARG BASE=node:22-bookworm-slim$/m);
	assert.match(text, /^FROM \$\{BASE\}$/m);
	assert.match(text, /npm install -g @earendil-works\/pi-coding-agent@1\.2\.3\b/);
	assert.match(text, /apt-get install .*\bgit\b.*\bbash\b.*\bripgrep\b.*\bca-certificates\b/);
	// Pi finds fdfind on PATH; an fd it downloaded into /home/agent could not run from that noexec tmpfs.
	assert.match(text, /apt-get install .*\bfd-find\b/);
	assert.match(text, /useradd .*-u 1000\b.* agent\b/);
	assert.match(text, /Alpine/);
	const installs = text.split("\n").filter((line) => line.startsWith('RUN ["pi", "install"'));
	assert.deepEqual(installs, [
		'RUN ["pi", "install", "/opt/pstack"]',
		'RUN ["pi", "install", "npm:pi-tuck@1.18.1"]',
		'RUN ["pi", "install", "npm:@henryqw/pi-codegraph@0.10.0"]',
	]);
	assert.equal(text.match(/pi-coding-agent@/g)?.length, 1);
	// After every install: Pi makes its agent folder 0700 and auth.json 0600 as root, and agents run as uid 1000.
	const lines = text.split("\n");
	const opened = lines.indexOf("RUN chmod -R a+rX /opt/pi-agent && rm -f /opt/pi-agent/auth.json");
	assert.ok(opened > lines.findLastIndex((line) => line.startsWith('RUN ["pi", "install"')), "the agent folder is opened after the last install");
	assert.ok(!text.includes("{{"), "no template placeholder is left");
	assert.ok(existsSync(join(ctx.dir, "pstack", "sandbox", "Containerfile")), "sandbox/ travels with pi-pstack");
});

test("piVersion is the installed Pi's version", () => {
	const pkg = JSON.parse(readFileSync(join(REPO, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8"));
	assert.equal(piVersion(), pkg.version);
});

function fakeEngine(codes: Record<string, number>, output = ""): { run: ExecLike; calls: { file: string; args: string[]; timeoutMs: number }[] } {
	const calls: { file: string; args: string[]; timeoutMs: number }[] = [];
	const run: ExecLike = async (file, args, timeoutMs) => {
		calls.push({ file, args, timeoutMs });
		return { code: codes[args[0] === "image" ? "inspect" : "build"] ?? 0, stdout: output };
	};
	return { run, calls };
}

test("ensureImage builds nothing when the tag is already there", async () => {
	const { run, calls } = fakeEngine({ inspect: 0 });
	await ensureImage("podman", "/usr/bin/podman", { dir: "/ctx", tag: "pstack-agent:abc" }, undefined, run);
	assert.deepEqual(
		calls.map((c) => [c.file, c.args]),
		[["/usr/bin/podman", ["image", "inspect", "pstack-agent:abc"]]],
	);
});

test("ensureImage builds a missing tag with the base and a long timeout", async () => {
	const { run, calls } = fakeEngine({ inspect: 1, build: 0 });
	await ensureImage("docker", "docker", { dir: "/ctx", tag: "pstack-agent:abc" }, "python:3.12-slim", run);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].args, ["build", "-t", "pstack-agent:abc", "--build-arg", "BASE=python:3.12-slim", "-f", join("/ctx", "Containerfile"), "/ctx"]);
	assert.equal(calls[1].timeoutMs, 30 * 60_000);
	const plain = fakeEngine({ inspect: 1, build: 0 });
	await ensureImage("docker", "docker", { dir: "/ctx", tag: "pstack-agent:abc" }, undefined, plain.run);
	assert.ok(!plain.calls[1].args.includes("--build-arg"));
});

test("a failed build throws with the end of the build output", async () => {
	const output = [...Array.from({ length: 50 }, (_, i) => `step ${i}`), "pstack: Alpine base images are not supported"].join("\n");
	const { run } = fakeEngine({ inspect: 1, build: 1 }, output);
	await assert.rejects(ensureImage("docker", "docker", { dir: "/ctx", tag: "pstack-agent:abc" }, "alpine", run), (error: Error) => {
		assert.match(error.message, /Alpine base images are not supported/);
		assert.ok(!error.message.includes("step 0\n"), "only the last lines");
		return true;
	});
});

test("a failed build's stderr, where BuildKit writes its errors, is in the message", async () => {
	const run: ExecLike = async (_file, args) => (args[0] === "image" ? { code: 1, stdout: "" } : { code: 1, stdout: "#1 building\n", stderr: "ERROR: failed to solve: apt-get exited 100\n" });
	await assert.rejects(ensureImage("docker", "docker", { dir: "/ctx", tag: "pstack-agent:abc" }, undefined, run), /failed to solve: apt-get exited 100/);
});

test("a failed build's message keeps a character that two chunks of output share", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pstack-image-"));
	// Node stands in for the engine: this file runs before the arguments mean anything to it, and ends the process.
	const engine = join(dir, "engine.cjs").replaceAll("\\", "/");
	writeFileSync(engine, `const b = Buffer.from("café"); const { writeSync } = require("node:fs");
writeSync(2, b.subarray(0, 4)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); writeSync(2, b.subarray(4)); process.exit(1);`);
	const before = process.env.NODE_OPTIONS;
	process.env.NODE_OPTIONS = `--require "${engine}"`;
	try {
		await assert.rejects(ensureImage("docker", process.execPath, { dir: "/ctx", tag: "pstack-agent:abc" }, undefined), /exited 1:\ncafé$/);
	} finally {
		if (before === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = before;
		rmSync(dir, { recursive: true, force: true });
	}
});

function exportFiles(root: string, ...paths: string[]): { files: { path: string; base64: string }[]; skipped: { path: string; why: string }[] } {
	const out = execFileSync(process.execPath, [join(REPO, "sandbox", "export-files.mjs"), root, ...paths], { encoding: "utf8", maxBuffer: 64 << 20 });
	return JSON.parse(out);
}

test("export-files skips symlinks, .., absolute paths and oversized files", () => {
	const base = mkdtempSync(join(tmpdir(), "pstack-export-"));
	const root = join(base, "epic");
	const outside = join(base, "secrets");
	write(join(outside, "token.txt"), "ghp_secret");
	write(join(root, "spec.md"), "# spec");
	write(join(root, "proof", "s1", "log.txt"), "ok");
	write(join(root, "hard.md"), "linked");
	linkSync(join(root, "hard.md"), join(outside, "hard-copy.md"));
	// A junction needs no privilege on Windows and is an ordinary directory symlink elsewhere.
	symlinkSync(outside, join(root, "via"), "junction");
	write(join(root, "big.bin"), "");
	truncateSync(join(root, "big.bin"), 10 * 1024 * 1024 + 1);

	const result = exportFiles(root, "spec.md", "proof", "via", "via/token.txt", "../secrets/token.txt", join(outside, "token.txt"), "hard.md", "big.bin", "missing.md");
	assert.deepEqual(
		result.files.map((f) => [f.path, Buffer.from(f.base64, "base64").toString("utf8")]),
		[
			["spec.md", "# spec"],
			["proof/s1/log.txt", "ok"],
		],
	);
	const why = Object.fromEntries(result.skipped.map((s) => [s.path, s.why]));
	assert.deepEqual(Object.keys(why).sort(), ["../secrets/token.txt", "big.bin", "hard.md", "missing.md", "via", "via/token.txt", join(outside, "token.txt")].sort());
	assert.match(why.via, /symlink/);
	assert.match(why["via/token.txt"], /symlink/);
	assert.match(why["../secrets/token.txt"], /\.\./);
	assert.match(why[join(outside, "token.txt")], /absolute/);
	assert.match(why["hard.md"], /hard link/);
	assert.match(why["big.bin"], /10 MiB/);
	assert.ok(!JSON.stringify(result).includes(Buffer.from("ghp_secret").toString("base64")));
});

test("export-files refuses names a Windows host would read as another path or a device", () => {
	for (const bad of ["..\\..\\workflow.json", "a:b", "C:", "ctl\u0001", "tab\tname", "trailing.", "trailing ", "CON", "nul.txt", "com1", "LPT9.log", "conin$", "a|b", "a?b", "a*b", "a<b", "", ".", ".."]) {
		assert.ok(nameProblem(bad), `rejects ${JSON.stringify(bad)}`);
	}
	for (const good of ["spec.md", "proof", ".hidden", "console.log", "a b.md", "con-notes.md", "nul_ok", "com10"]) {
		assert.equal(nameProblem(good), undefined, `accepts ${JSON.stringify(good)}`);
	}
	assert.equal(pathProblem("proof/s1/log.txt"), undefined);
	assert.match(pathProblem("proof/..\\..\\workflow.json") ?? "", /\.\./);
	assert.match(pathProblem("proof/../x") ?? "", /\.\./);
	assert.match(pathProblem("/etc/passwd") ?? "", /absolute/);
	assert.match(pathProblem("C:\\x") ?? "", /absolute/);
	assert.match(pathProblem("\\\\server\\share\\x") ?? "", /absolute/);
	assert.ok(pathProblem("proof/CON/x"));
});

test("export-files holds the total cap on bytes read, and a missing root still answers", () => {
	const root = mkdtempSync(join(tmpdir(), "pstack-export-cap-"));
	for (const name of ["a", "b", "c"]) write(join(root, name), "x".repeat(100));
	write(join(root, "d"), "x".repeat(101));
	const result = exportWith(root, ["."], { file: 100, total: 250 });
	assert.deepEqual(result.files.map((f: { path: string }) => f.path), ["a", "b"]);
	assert.deepEqual(result.skipped, [
		{ path: "c", why: "over 250 bytes in total" },
		{ path: "d", why: "over 100 bytes" },
	]);
	assert.deepEqual(exportFiles(join(root, "gone"), "spec.md"), { files: [], skipped: [{ path: "spec.md", why: "root missing" }] });
});

test("export-files --max-total lowers the total cap and skips what does not fit", () => {
	const root = mkdtempSync(join(tmpdir(), "pstack-export-max-"));
	for (const name of ["a", "b", "c"]) write(join(root, name), "x".repeat(100));
	const result = exportFiles("--max-total", "250", root, ".");
	assert.deepEqual(result.files.map((f) => f.path), ["a", "b"]);
	assert.deepEqual(result.skipped, [{ path: "c", why: "over 250 bytes in total" }]);
	// A lower total than the per-file cap caps each file too.
	assert.deepEqual(exportFiles("--max-total", "50", root, "a").skipped, [{ path: "a", why: "over 50 bytes" }]);
	assert.throws(() => execFileSync(process.execPath, [join(REPO, "sandbox", "export-files.mjs"), "--max-total", "lots", root, "a"], { stdio: "pipe" }), /--max-total needs a whole number/);
});
