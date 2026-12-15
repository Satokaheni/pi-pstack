import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { createFindToolDefinition, createLsToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { streamExec } from "../extensions/pstack/engine.ts";
import { PausedSandbox } from "../extensions/pstack/isolation.ts";
import { isSandboxPaused, PlainSandbox, SandboxPaused } from "../extensions/pstack/sandbox.ts";
import { asToolContainer, bashOperations, containerGrep, containerPath, findOperations, lsOperations, readOperations, resolveToolPath, type ToolContainer } from "../extensions/pstack/sandbox-tools.ts";
import { CONTAINER, type ContainerCall, fakeContainer, type StreamReply } from "./wiring-helpers.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "pstack-tools-")));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
/** A fresh checkout on the host with a text file, a folder and a PNG. */
function checkout(): string {
	const root = join(base, `repo${++n}`, "code");
	mkdirSync(join(root, "sub", "deep"), { recursive: true });
	writeFileSync(join(root, "notes.txt"), "line one\nline two\n");
	writeFileSync(join(root, "sub", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(root, "image.png"), PNG);
	return root;
}
// A 1x1 PNG: bytes a text decoding would mangle.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const ctx = (cwd: string) => ({ cwd }) as never;
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map((c) => c.text ?? `[${c.type}]`).join("\n");
const run = (tool: { execute: (...args: never[]) => Promise<unknown> }, params: Record<string, unknown>, cwd: string) =>
	(tool.execute as (...args: unknown[]) => Promise<{ content: { type: string; text?: string; data?: string }[] }>)("call", params, undefined, undefined, ctx(cwd));
const runOf = (call: ContainerCall) => call.runId as string;
const stopOf = (calls: string[][], runId: string) => calls.some((args) => args.join(" ") === `exec ${CONTAINER} /opt/pstack/sandbox/stop-agent.sh ${runId}`);

test("streamExec streams stdout and stderr as they come, with no shell, and a kill by the signal is a null code", async () => {
	const out: string[] = [];
	const err: string[] = [];
	const done = await streamExec(process.execPath, ["-e", "process.stdout.write('out;'); process.stderr.write('err;'); process.exit(3)", "$HOME"], {
		onData: (data) => out.push(data.toString()),
		onStderr: (data) => err.push(data.toString()),
	});
	assert.deepEqual(done, { code: 3 });
	assert.equal(out.join(""), "out;");
	assert.equal(err.join(""), "err;");
	const both: string[] = [];
	await streamExec(process.execPath, ["-e", "process.stdout.write('a'); process.stderr.write('b')"], { onData: (data) => both.push(data.toString()) });
	assert.deepEqual(both.join("").split("").sort(), ["a", "b"], "without onStderr, stderr goes to onData");

	const stop = new AbortController();
	const started = Date.now();
	const hung = streamExec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { onData: () => {}, signal: stop.signal });
	setTimeout(() => stop.abort(), 200);
	assert.deepEqual(await hung, { code: null });
	assert.ok(Date.now() - started < 5000);
	assert.deepEqual(await streamExec(join(base, "no-such-program"), [], { onData: () => {} }), { code: null }, "a missing program does not reject");
});

test("orchestrator-mode bash runs in the container: bash -c through run-agent.sh, output streamed, the session's folder mapped", async () => {
	const root = checkout();
	process.env.PSTACK_TEST_NAME = "kept";
	process.env.GH_TOKEN_FOR_TEST = "ghp_secret";
	try {
		const { sandbox, commands } = fakeContainer({ mainRoot: root, stream: () => ({ stdout: "hello\n", stderr: "warn\n", code: 0 }) });
		const chunks: string[] = [];
		const result = await bashOperations(sandbox).exec("echo hello; ls ~/.claude", join(root, "sub"), { onData: (d) => chunks.push(d.toString()), env: { GH_TOKEN: "ghp_secret" } });
		assert.deepEqual(result, { exitCode: 0 });
		assert.deepEqual(chunks, ["hello\n", "warn\n"]);
		const [call] = commands;
		assert.equal(call.dir, "/src/sub");
		assert.deepEqual(call.command, ["bash", "-c", "echo hello; ls ~/.claude"], "through run-agent.sh");
		assert.match(runOf(call), /^[A-Za-z0-9._-]+$/);
		// Names only on the command line; the values are the PSTACK_ ones, never the host's or Pi's environment.
		assert.ok(call.envNames.includes("PSTACK_IN_SANDBOX") && call.envNames.includes("PSTACK_TEST_NAME"));
		assert.ok(!call.envNames.some((name) => name.startsWith("GH_") || name.includes("API_KEY")));
		assert.ok(Object.keys(call.env ?? {}).every((name) => name.startsWith("PSTACK_")));
		assert.equal(call.env?.PSTACK_TEST_NAME, "kept");

		// A cwd outside the checkout starts at /src.
		commands.length = 0;
		await bashOperations(sandbox).exec("pwd", base, { onData: () => {} });
		assert.equal(commands[0].dir, "/src");
	} finally {
		delete process.env.PSTACK_TEST_NAME;
		delete process.env.GH_TOKEN_FOR_TEST;
	}
});

test("in a linked worktree session, bash starts in /session: in the session's folder, or at its root for a cwd outside it", async () => {
	const root = checkout();
	const session = join(root, "..", "feature");
	mkdirSync(join(session, "sub"), { recursive: true });
	const { sandbox, commands } = fakeContainer({ mainRoot: root, session });
	await bashOperations(sandbox).exec("pwd", join(session, "sub"), { onData: () => {} });
	await bashOperations(sandbox).exec("pwd", base, { onData: () => {} });
	await bashOperations(sandbox).exec("pwd", join(root, "sub"), { onData: () => {} });
	assert.deepEqual(commands.map((call) => call.dir), ["/session/sub", "/session", "/src/sub"]);
	assert.equal(containerPath(sandbox, "/session/notes.txt"), "/session/notes.txt", "a /session path the model gives passes through");
});

test("bash's abort and timeout stop the run's process group in the container, under the same run id", async () => {
	const root = checkout();
	const { sandbox, commands, calls } = fakeContainer({ mainRoot: root, stream: () => "hang" });

	const abort = new AbortController();
	const aborted = bashOperations(sandbox).exec("sleep 100", root, { onData: () => {}, signal: abort.signal });
	setTimeout(() => abort.abort(), 20);
	await assert.rejects(aborted, { message: "aborted" });
	assert.ok(stopOf(calls, runOf(commands[0])), "the abort ran stop-agent.sh for the run");

	await assert.rejects(bashOperations(sandbox).exec("sleep 100", root, { onData: () => {}, timeout: 0.05 }), { message: "timeout:0.05" });
	assert.ok(stopOf(calls, runOf(commands[1])), "the timeout ran stop-agent.sh for the run");
	assert.notEqual(runOf(commands[0]), runOf(commands[1]));
	assert.equal(sandbox.lost, false);
});

test("a failed bash exit is the command's own while the container runs, and SandboxPaused once the engine is gone", async () => {
	const root = checkout();
	let alive = true;
	const { sandbox } = fakeContainer({ mainRoot: root, alive: () => alive, stream: () => ({ stdout: "1 failing\n", code: 1 }) });
	assert.deepEqual(await bashOperations(sandbox).exec("npm test", root, { onData: () => {} }), { exitCode: 1 });
	alive = false;
	await assert.rejects(bashOperations(sandbox).exec("npm test", root, { onData: () => {} }), (error: Error) => error instanceof SandboxPaused && /the docker engine stopped answering/.test(error.message));
	assert.equal(sandbox.lost, true);
	await assert.rejects(readOperations(sandbox).access(join(root, "notes.txt")), SandboxPaused, "every later call refuses too");
});

test("read and ls map host paths under the checkout to /src", async () => {
	const root = checkout();
	const { sandbox, commands } = fakeContainer({ mainRoot: root });
	const read = createReadToolDefinition(root, { operations: readOperations(sandbox) });
	assert.equal(textOf(await run(read, { path: "notes.txt" }, root)), "line one\nline two\n");
	assert.deepEqual(
		commands.map((c) => c.command),
		[
			["test", "-r", "/src/notes.txt"],
			["base64", "-w0", "--", "/src/notes.txt"],
		],
		"one read of the file serves the image check and the text",
	);
	assert.ok(commands.every((c) => c.envNames.length === 0), "file tools get no environment");

	// A relative path resolves against the tool's cwd before it is mapped.
	commands.length = 0;
	assert.equal(textOf(await run(createReadToolDefinition(root, { operations: readOperations(sandbox) }), { path: "../notes.txt", limit: 1 }, join(root, "sub"))).split("\n")[0], "line one");
	assert.deepEqual(commands[0].command, ["test", "-r", "/src/notes.txt"]);

	commands.length = 0;
	const ls = createLsToolDefinition(root, { operations: lsOperations(sandbox) });
	assert.equal(textOf(await run(ls, {}, root)), "image.png\nnotes.txt\nsub/");
	assert.equal(textOf(await run(createLsToolDefinition(root, { operations: lsOperations(sandbox) }), { path: "sub" }, root)), "a.ts\ndeep/");
	assert.deepEqual(
		commands.map((c) => [c.command[0], c.command[1], c.command[3], c.command[4]]),
		[
			["node", "-e", "--", "/src"],
			["node", "-e", "--", "/src/sub"],
		],
		"one exec per listing",
	);
	await assert.rejects(run(createLsToolDefinition(root, { operations: lsOperations(sandbox) }), { path: "missing" }, root), /Path not found/);
	await assert.rejects(run(createLsToolDefinition(root, { operations: lsOperations(sandbox) }), { path: "notes.txt" }, root), /Not a directory/);
});

test("read brings images and binary files out intact", async () => {
	const root = checkout();
	const { sandbox } = fakeContainer({ mainRoot: root, volume: { "/work/trees/s1-a1/shot.png": PNG, "/work/trees/s1-a1/blob.bin": Buffer.from([0, 255, 128, 10, 13, 0]) } });
	const read = createReadToolDefinition(root, { operations: readOperations(sandbox), autoResizeImages: false });
	const image = await run(read, { path: "image.png" }, root);
	assert.equal(image.content[1].type, "image");
	assert.deepEqual(Buffer.from(image.content[1].data as string, "base64"), PNG);
	const fromVolume = await run(read, { path: "/work/trees/s1-a1/shot.png" }, root);
	assert.deepEqual(Buffer.from(fromVolume.content[1].data as string, "base64"), PNG);

	const bytes = await readOperations(sandbox).readFile("/work/trees/s1-a1/blob.bin");
	assert.deepEqual([...bytes], [0, 255, 128, 10, 13, 0]);
});

test("a path outside the checkout is refused", async () => {
	const root = checkout();
	const { sandbox, calls } = fakeContainer({ mainRoot: root });
	const outsideAbs = process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/passwd";
	const refusals: [string, string][] = [
		["~/.claude/.env", join(homedir(), ".claude", ".env")],
		[outsideAbs, outsideAbs],
		["../../secret.txt", join(root, "..", "..", "secret.txt")],
		[join(root, "..", "code-other", "x"), join(root, "..", "code-other", "x")],
		[pathToFileURL(join(homedir(), ".claude", ".env")).href, join(homedir(), ".claude", ".env")],
	];
	// Only Windows reads these as paths off the checkout; elsewhere a backslash is part of a file name.
	if (process.platform === "win32") refusals.push(["\\\\server\\share\\x", "\\\\server\\share\\x"], ["C:\\Users\\Public\\x.txt", "C:\\Users\\Public\\x.txt"]);
	for (const [given, resolved] of refusals) {
		const message = `${resolved} is outside the sandbox`;
		await assert.rejects(run(createReadToolDefinition(root, { operations: readOperations(sandbox) }), { path: given }, root), { message }, given);
		await assert.rejects(run(createLsToolDefinition(root, { operations: lsOperations(sandbox) }), { path: given }, root), { message }, given);
		await assert.rejects(run(createFindToolDefinition(root, { operations: findOperations(sandbox) }), { pattern: "*", path: given }, root), { message }, given);
		await assert.rejects(run({ execute: containerGrep(sandbox) as never }, { pattern: "x", path: given }, root), { message }, given);
	}
	assert.deepEqual(calls, [], "nothing outside the checkout is even asked about in the container");

	// The container's own folders pass through; a .. that climbs out of them is refused.
	assert.equal(containerPath(sandbox, "/work/epics/x/spec.md"), "/work/epics/x/spec.md");
	assert.equal(containerPath(sandbox, "/src/sub/a.ts"), "/src/sub/a.ts");
	assert.equal(containerPath(sandbox, join(root, "sub", "a.ts")), "/src/sub/a.ts");
	assert.throws(() => containerPath(sandbox, "/work/../etc/passwd"), /is outside the sandbox/);
	assert.throws(() => containerPath(sandbox, "/workshop/x"), /is outside the sandbox/);
});

test("a tool path resolves exactly as Pi's own tools resolve it, so the sandbox check sees the path Pi would open", async () => {
	const root = checkout();
	const given = [
		"README.md",
		"@sub/a.ts",
		"~",
		"~/.claude/.env",
		"~\\.claude\\.env",
		"../outside.txt",
		pathToFileURL(join(homedir(), ".claude", ".env")).href,
		"\\\\server\\share\\x",
		"//server/share/x",
		"C:\\Users\\Public\\x.txt",
		"/c/Users/Public/x.txt",
		"/mnt/c/Users",
		"/c/x\\y",
		"/work/epics/x",
		"a\u00A0b.txt",
	];
	for (const p of given) {
		const seen: string[] = [];
		const stop = (hostPath: string) => {
			seen.push(hostPath);
			throw new Error("stop");
		};
		const read = createReadToolDefinition(root, { operations: { access: async (h) => stop(h), readFile: async () => Buffer.from(""), detectImageMimeType: async () => undefined } });
		const ls = createLsToolDefinition(root, { operations: { exists: async (h) => stop(h), stat: async () => ({ isDirectory: () => true }), readdir: async () => [] } });
		const find = createFindToolDefinition(root, { operations: { exists: async (h) => stop(h), glob: async () => [] } });
		await assert.rejects(run(read, { path: p }, root));
		await assert.rejects(run(ls, { path: p }, root));
		await assert.rejects(run(find, { pattern: "*", path: p }, root));
		const mine = resolveToolPath(p, root);
		assert.deepEqual(seen, [mine, mine, mine], p);
	}
});

test("find lists with rg --files: the pattern is only ever -g's value, and -- comes before the folder", async () => {
	const root = checkout();
	const rgCalls: ContainerCall[] = [];
	const { sandbox } = fakeContainer({
		mainRoot: root,
		rg: (call) => (rgCalls.push(call), { code: 0, stdout: "./sub/a.ts\n./sub/deep/b.ts\n./c.ts\n" }),
	});
	const find = createFindToolDefinition(root, { operations: findOperations(sandbox) });
	assert.equal(textOf(await run(find, { pattern: "*.ts", limit: 2 }, root)), "sub/a.ts\nsub/deep/b.ts\n\n[2 results limit reached]");
	const [call] = rgCalls;
	assert.equal(call.dir, "/src");
	assert.deepEqual(call.command, ["rg", "--files", "--no-config", "--hidden", "--color=never", "--glob-case-insensitive", "-g", "*.ts", "-g", "!**/node_modules/**", "-g", "!**/.git/**", "--", "."]);

	rgCalls.length = 0;
	await run(createFindToolDefinition(root, { operations: findOperations(sandbox) }), { pattern: "--pre=/bin/sh", path: "sub" }, root);
	assert.deepEqual(rgCalls[0].command.slice(6, 9), ["-g", "--pre=/bin/sh", "-g"], "a pattern like a flag is -g's value");
	assert.equal(rgCalls[0].dir, "/src/sub");
	assert.deepEqual(rgCalls[0].command.slice(-2), ["--", "."]);

	const none = fakeContainer({ mainRoot: root, rg: () => ({ code: 1, stdout: "" }) });
	assert.equal(textOf(await run(createFindToolDefinition(root, { operations: findOperations(none.sandbox) }), { pattern: "*.zig" }, root)), "No files found matching pattern");
	const broken = fakeContainer({ mainRoot: root, rg: () => ({ code: 2, stdout: "", stderr: "rg: bad glob\n" }) });
	await assert.rejects(run(createFindToolDefinition(root, { operations: findOperations(broken.sandbox) }), { pattern: "[" }, root), /rg: bad glob/);
});

const match = (file: string, line: number, text: string, type = "match") => JSON.stringify({ type, data: { path: { text: file }, line_number: line, lines: { text: `${text}\n` } } });

test("grep runs rg in the container with -e and --, and formats and limits its matches as the built-in does", async () => {
	const root = checkout();
	const replies: StreamReply[] = [];
	const { sandbox, commands } = fakeContainer({ mainRoot: root, stream: () => replies.shift() ?? { code: 1 } });
	const grep = { execute: containerGrep(sandbox) as never };

	replies.push({ stdout: `${[match("./sub/a.ts", 1, "export const a = 1;"), match("./notes.txt", 2, "line two"), match("./notes.txt", 3, "more")].join("\n")}\n{"type":"summary"}\n`, code: 0 });
	const text = textOf(await run(grep, { pattern: "--pre=/bin/sh", glob: "*.ts", ignoreCase: true, literal: true, context: 1, limit: 2 }, root));
	// The third match falls in the last allowed match's trailing context, so it shows as context, and proves the limit.
	assert.equal(text, "sub/a.ts:1: export const a = 1;\nnotes.txt:2: line two\nnotes.txt-3- more\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]");
	const call = commands.find((c) => c.command.includes("rg")) as ContainerCall;
	assert.equal(call.dir, "/src");
	assert.deepEqual(call.command, ["rg", "--no-config", "--json", "--line-number", "--color=never", "--hidden", "--ignore-case", "--fixed-strings", "-g", "*.ts", "--context", "1", "-e", "--pre=/bin/sh", "--", "."]);

	// A file is searched by its container path, and shown by its name.
	commands.length = 0;
	replies.push({ stdout: `${match("/src/notes.txt", 1, "line one")}\n`, code: 0 });
	assert.equal(textOf(await run(grep, { pattern: "one", path: "notes.txt" }, root)), "notes.txt:1: line one");
	assert.deepEqual(commands.at(-1)?.command.slice(-4), ["-e", "one", "--", "/src/notes.txt"]);

	replies.push({ code: 1 });
	assert.equal(textOf(await run(grep, { pattern: "nothing" }, root)), "No matches found");
	replies.push({ stderr: "rg: regex parse error\n", code: 2 });
	await assert.rejects(run(grep, { pattern: "(" }, root), /rg: regex parse error/);
	await assert.rejects(run(grep, { pattern: "x", path: "missing" }, root), /Path not found/);
});

test("grep's error from the container keeps a character that two chunks share", async () => {
	const root = checkout();
	const { sandbox } = fakeContainer({ mainRoot: root });
	const error = Buffer.from("rg: café");
	const stream: ToolContainer["stream"] = async (_command, _dir, o) => {
		for (const part of [error.subarray(0, 8), error.subarray(8)]) (o.onStderr ?? o.onData)(part);
		return { code: 2, aborted: false, timedOut: false };
	};
	const grep = { execute: containerGrep(Object.assign(sandbox, { stream })) as never };
	await assert.rejects(run(grep, { pattern: "x" }, root), { message: "rg: café" });
});

test("grep stops rg in the container once the limit is proven, and an abort stops it too", async () => {
	const root = checkout();
	let reply: "hang" | { stdout: string; code: null } = "hang";
	const { sandbox, calls } = fakeContainer({ mainRoot: root, stream: () => reply });
	const grep = { execute: containerGrep(sandbox) as never };
	const stopped = () => calls.filter((args) => args.includes("/opt/pstack/sandbox/stop-agent.sh")).length;

	const abort = new AbortController();
	const aborted = (grep.execute as (...a: unknown[]) => Promise<unknown>)("call", { pattern: "x" }, abort.signal, undefined, ctx(root));
	setTimeout(() => abort.abort(), 20);
	await assert.rejects(aborted, /Operation aborted/);
	assert.equal(stopped(), 1);

	// Two matches past a limit of 1: the run is stopped (a null exit while the container runs) and the notice shown.
	reply = { stdout: `${match("./a", 1, "x")}\n${match("./a", 2, "x")}\n`, code: null };
	assert.match(textOf(await run(grep, { pattern: "x", limit: 1 }, root)), /^a:1: x\n\n\[1 matches limit reached/);
	assert.equal(stopped(), 2);
});

test("read, ls and find run through run-agent.sh: an abort stops the command in the container, and a timeout says so", async () => {
	const root = checkout();
	const { sandbox, commands, calls } = fakeContainer({ mainRoot: root, hang: (call) => call.command[0] === "base64" || call.command[0] === "node" });
	// The operations get the call's signal, as index.ts makes them per call.
	const tools = [
		(signal: AbortSignal) => [createReadToolDefinition(root, { operations: readOperations(sandbox, signal) }), { path: "notes.txt" }] as const,
		(signal: AbortSignal) => [createLsToolDefinition(root, { operations: lsOperations(sandbox, { signal }) }), {}] as const,
	];
	for (const make of tools) {
		const abort = new AbortController();
		const [tool, params] = make(abort.signal);
		const pending = (tool.execute as (...a: unknown[]) => Promise<unknown>)("call", params, abort.signal, undefined, ctx(root));
		setTimeout(() => abort.abort(), 20);
		await assert.rejects(pending, /Operation aborted/);
		const hung = commands.at(-1) as ContainerCall;
		assert.ok(hung.runId, "the command ran through run-agent.sh");
		// Pi's tool settles at once; the stop in the container follows.
		for (let i = 0; i < 50 && !stopOf(calls, runOf(hung)); i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(stopOf(calls, runOf(hung)), `stop-agent.sh stopped ${hung.command[0]} in the container`);
	}

	// A timeout comes back as one, with the run stopped in the container.
	calls.length = 0;
	const timed = await sandbox.exec(["base64", "-w0", "--", "/src/notes.txt"], "/", { timeoutMs: 30 });
	assert.equal(timed.timedOut, true);
	assert.ok(stopOf(calls, runOf(commands.at(-1) as ContainerCall)));
	const stub: ToolContainer = {
		exec: async () => ({ code: null, stdout: "", stderr: "", truncated: false, aborted: false, timedOut: true }),
		stream: async () => ({ code: 0, aborted: false, timedOut: false }),
		toSandboxPath: (p: string) => sandbox.toSandboxPath(p),
	};
	await assert.rejects(readOperations(stub).access(join(root, "notes.txt")), { message: "test timed out in the container" });
	await assert.rejects(findOperations(stub).glob("*", root, { ignore: [], limit: 5 }), { message: "rg timed out in the container" });
});

test("ls cuts the listing at its limit inside the container, sorted and without unstatable entries, as the built-in does", async () => {
	const root = checkout();
	for (const name of ["B.md", "a.md", "c.md"]) writeFileSync(join(root, "sub", "deep", name), "");
	const { sandbox, commands } = fakeContainer({ mainRoot: root });
	const ls = createLsToolDefinition(root, { operations: lsOperations(sandbox, { limit: 2 }) });
	assert.equal(textOf(await run(ls, { path: "sub/deep", limit: 2 }, root)), "a.md\nB.md\n\n[2 entries limit reached. Use limit=4 for more]");
	assert.deepEqual(commands[0].command.slice(-3), ["--", "/src/sub/deep", "2"]);
	const exact = createLsToolDefinition(root, { operations: lsOperations(sandbox, { limit: 3 }) });
	assert.equal(textOf(await run(exact, { path: "sub/deep", limit: 3 }, root)), "a.md\nB.md\nc.md", "exactly the limit shows no notice");
});

test("a sandbox is told by its shape, not its class, so a core made before a /reload still works", () => {
	const root = checkout();
	const { sandbox } = fakeContainer({ mainRoot: root });
	// Another module load's ContainerSandbox: the same shape from a different class.
	class OlderContainer {
		readonly mode = "container";
		exec = sandbox.exec.bind(sandbox);
		stream = sandbox.stream.bind(sandbox);
		toSandboxPath = sandbox.toSandboxPath.bind(sandbox);
		status = () => "isolated: docker";
	}
	const older = new OlderContainer();
	assert.equal(asToolContainer(older as never), older);
	assert.equal(asToolContainer(sandbox), sandbox);
	const plain = new PlainSandbox({} as never);
	assert.equal(asToolContainer(plain), undefined, "a plain sandbox is refused");
	assert.equal(asToolContainer({ ...plain, mode: "plain", exec: () => {}, stream: () => {}, toSandboxPath: () => "" } as never), undefined, "a plain mode is refused whatever it has");
	assert.equal(asToolContainer(new PausedSandbox("paused")), undefined, "a paused sandbox has no exec");

	class OlderPaused extends Error {
		override name = "SandboxPaused";
	}
	assert.equal(isSandboxPaused(new OlderPaused("the engine stopped answering")), true);
	assert.equal(isSandboxPaused(new SandboxPaused("x")), true);
	assert.equal(isSandboxPaused(new Error("x")), false);
});
