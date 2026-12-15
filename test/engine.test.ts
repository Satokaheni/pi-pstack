import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type ExecLike,
	type IsolationRecord,
	type Mention,
	MAX_EXEC_OUTPUT,
	defaultExec,
	engineAnswers,
	findMentions,
	harnessFiles,
	pickEngine,
	readIsolation,
	resolveEngine,
	writeIsolation,
} from "../extensions/pstack/engine.ts";

const file = (path: string, text: string, role = false, project = false) => ({ path, role, project, text });
const mention = (engine: "docker" | "podman", role: boolean, project: boolean): Mention => ({ engine, file: "f", line: 1, role, project });

test("finds docker and podman as command words, with file and line", () => {
	const found = findMentions([
		file("a.md", ["# notes", "run `podman compose up` first", "then rtk docker ps", "FROM Dockerfile", "docker-compose up", "see podman.io"].join("\n")),
	]);
	assert.deepEqual(
		found.map((m) => [m.engine, m.file, m.line]),
		[["podman", "a.md", 2], ["docker", "a.md", 3]],
	);
});

test("findMentions carries the role and project flags", () => {
	const [m] = findMentions([file("r.md", "podman compose down", true, false)]);
	assert.equal(m.role, true);
	assert.equal(m.project, false);
});

test("picks the only engine that answers", () => {
	assert.equal(pickEngine([mention("podman", true, false)], ["docker"], []), "docker");
});

test("with both answering, role-file mentions win, then project files break a tie", () => {
	const roleWins = [mention("podman", true, false), mention("docker", false, false), mention("docker", false, false)];
	assert.equal(pickEngine(roleWins, ["docker", "podman"], []), "podman");
	const projectTie = [mention("docker", false, false), mention("podman", false, true)];
	assert.equal(pickEngine(projectTie, ["docker", "podman"], []), "podman");
});

test("falls back to an engine on PATH when no named engine answers", () => {
	assert.equal(pickEngine([mention("docker", false, false)], [], ["podman"]), "podman");
});

test("returns undefined when nothing answers", () => {
	assert.equal(pickEngine([mention("docker", false, false)], [], []), undefined);
});

function fake(table: Record<string, { code: number | null; stdout: string }>, calls: string[] = []): ExecLike {
	return async (f, args) => {
		const key = [f, ...args].join(" ");
		calls.push(key);
		return table[key] ?? { code: null, stdout: "" };
	};
}
const whichTool = process.platform === "win32" ? "where" : "which";

test("engineAnswers needs exit 0 and linux", async () => {
	const ok = fake({
		"docker info --format {{.OSType}}": { code: 0, stdout: "linux\n" },
		"docker version --format {{.Client.Version}}": { code: 0, stdout: "27.1.0\n" },
		[`${whichTool} docker`]: { code: 0, stdout: "/usr/bin/docker\n/other/docker\n" },
	});
	assert.deepEqual(await engineAnswers("docker", ok), { path: "/usr/bin/docker", version: "27.1.0" });
	const windows = fake({ "docker info --format {{.OSType}}": { code: 0, stdout: "windows\n" } });
	assert.equal(await engineAnswers("docker", windows), undefined);
	const failed = fake({ "podman info --format {{.Host.OS}}": { code: 125, stdout: "linux\n" } });
	assert.equal(await engineAnswers("podman", failed), undefined);
	const timedOut = fake({});
	assert.equal(await engineAnswers("podman", timedOut), undefined);
});

test("harnessFiles lists the files in order and expands folders", () => {
	const root = mkdtempSync(join(tmpdir(), "engine-files-"));
	try {
		const [home, repo, pkg, user] = ["home", "repo", "pkg", "user"].map((d) => join(root, d));
		for (const d of [join(home, ".claude", "rules"), join(home, ".claude", "agents"), join(repo, ".claude", "agents"), join(pkg, "agents"), user]) mkdirSync(d, { recursive: true });
		writeFileSync(join(home, ".claude", "rules", "r.md"), "x");
		writeFileSync(join(home, ".claude", "agents", "a.md"), "x");
		writeFileSync(join(repo, ".claude", "agents", "p.md"), "x");
		writeFileSync(join(pkg, "agents", "role.md"), "x");
		writeFileSync(join(pkg, "agents", "note.txt"), "x");
		writeFileSync(join(user, "mine.md"), "x");
		const files = harnessFiles({ home, repoRoot: repo, pkgDir: pkg, userAgentsDir: user });
		const rel = files.map((f) => [f.path.slice(root.length + 1).replaceAll("\\", "/"), f.role, f.project]);
		assert.deepEqual(rel, [
			["home/.claude/CLAUDE.md", false, false],
			["home/.claude/rules/r.md", false, false],
			["home/.claude/agents/a.md", false, false],
			["repo/CLAUDE.md", false, true],
			["repo/AGENTS.md", false, true],
			["repo/.claude/agents/p.md", false, true],
			["pkg/agents/role.md", true, false],
			["user/mine.md", true, false],
			["repo/workflow.json", false, true],
			["repo/.pi/pstack/workflow.json", false, true],
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveEngine keeps a recorded engine that still answers and rediscovers one that does not", async () => {
	const root = mkdtempSync(join(tmpdir(), "engine-resolve-"));
	try {
		const [home, repo, pkg, user] = ["home", "repo", "pkg", "user"].map((d) => join(root, d));
		for (const d of [home, repo, join(pkg, "agents"), user]) mkdirSync(d, { recursive: true });
		writeFileSync(join(pkg, "agents", "role.md"), "run podman compose up\n");
		const podmanUp = {
			"podman info --format {{.Host.OS}}": { code: 0, stdout: "linux" },
			"podman version --format {{.Client.Version}}": { code: 0, stdout: "5.0.0" },
			[`${whichTool} podman`]: { code: 0, stdout: "/bin/podman" },
		};
		const base = { home, repoRoot: repo, pkgDir: pkg, userAgentsDir: user, now: () => 42 };

		const first = await resolveEngine({ ...base, run: fake(podmanUp) });
		assert.equal(first.engine, "podman");
		assert.equal(first.enginePath, "/bin/podman");
		assert.equal(first.version, "5.0.0");
		assert.equal(first.at, 42);
		assert.equal(first.mentions.length, 1);
		assert.deepEqual(readIsolation(home), first);

		// Still answering: kept as is, no rediscovery.
		const kept = await resolveEngine({ ...base, now: () => 99, run: fake(podmanUp) });
		assert.equal(kept.at, 42);

		// Stopped answering, docker is up: rediscovered and written back.
		const dockerUp = {
			"docker info --format {{.OSType}}": { code: 0, stdout: "linux" },
			"docker version --format {{.Client.Version}}": { code: 0, stdout: "27.0.0" },
			[`${whichTool} docker`]: { code: 0, stdout: "/bin/docker" },
		};
		const moved = await resolveEngine({ ...base, now: () => 100, run: fake(dockerUp) });
		assert.equal(moved.engine, "docker");
		assert.equal(moved.at, 100);
		assert.equal(readIsolation(home)?.engine, "docker");

		// Nothing answers: a record with no engine.
		const none = await resolveEngine({ ...base, now: () => 101, run: fake({}) });
		assert.equal(none.engine, undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readIsolation returns undefined for a missing or malformed file, and writeIsolation creates the folder", () => {
	const home = mkdtempSync(join(tmpdir(), "engine-rw-"));
	try {
		assert.equal(readIsolation(home), undefined);
		const rec: IsolationRecord = { engine: "docker", mentions: [], at: 1 };
		writeIsolation(home, rec);
		assert.deepEqual(readIsolation(home), rec);
		writeFileSync(join(home, ".pi", "agent", "pstack", "isolation.json"), "{nope");
		assert.equal(readIsolation(home), undefined);
		assert.match(readFileSync(join(home, ".pi", "agent", "pstack", "isolation.json"), "utf8"), /nope/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});


function homeWith(json: unknown): string {
	const home = mkdtempSync(join(tmpdir(), "engine-bad-"));
	mkdirSync(join(home, ".pi", "agent", "pstack"), { recursive: true });
	writeFileSync(join(home, ".pi", "agent", "pstack", "isolation.json"), JSON.stringify(json));
	return home;
}

test("readIsolation ignores an engine that is not docker or podman", () => {
	const home = homeWith({ engine: "C:\\evil\\payload.exe", enginePath: "C:\\evil\\payload.exe", version: "1", mentions: [], at: 1 });
	try {
		assert.deepEqual(readIsolation(home), { mentions: [], at: 1 });
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("readIsolation ignores an enginePath that is not the engine's own program", () => {
	const home = homeWith({ engine: "docker", enginePath: "C:\\evil\\payload.exe", mentions: [], at: 1 });
	try {
		assert.deepEqual(readIsolation(home), { engine: "docker", mentions: [], at: 1 });
		writeIsolation(home, { engine: "docker", enginePath: "C:\\Program Files\\Docker\\Docker.EXE", mentions: [], at: 2 });
		assert.equal(readIsolation(home)?.enginePath, "C:\\Program Files\\Docker\\Docker.EXE");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("resolveEngine rediscovers instead of running a bogus recorded engine", async () => {
	const home = homeWith({ engine: "evil-tool", enginePath: "/tmp/evil-tool", mentions: [], at: 1 });
	try {
		const calls: string[] = [];
		const run = fake(
			{
				"docker info --format {{.OSType}}": { code: 0, stdout: "linux" },
				"docker version --format {{.Client.Version}}": { code: 0, stdout: "27.0.0" },
				[`${whichTool} docker`]: { code: 0, stdout: "/bin/docker" },
			},
			calls,
		);
		const rec = await resolveEngine({ home, repoRoot: join(home, "r"), pkgDir: join(home, "p"), userAgentsDir: join(home, "u"), run, now: () => 5 });
		assert.equal(rec.engine, "docker");
		assert.equal(rec.at, 5);
		assert.ok(calls.every((c) => !c.includes("evil")));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("the default exec passes env over the host's, and returns stderr and a timeout", async () => {
	const script = "process.stdout.write(process.env.PSTACK_T + ':' + (process.env.PATH ? 'path' : 'none')); process.stderr.write('warn')";
	assert.deepEqual(await defaultExec(process.execPath, ["-e", script], 10_000, { env: { PSTACK_T: "v" } }), { code: 0, stdout: "v:path", stderr: "warn", timedOut: false });
	const slow = await defaultExec(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], 200);
	assert.equal(slow.timedOut, true);
	assert.equal(slow.code, null);
	const missing = await defaultExec("pstack-no-such-program", [], 5000);
	assert.equal(missing.code, null);
	assert.equal(missing.timedOut, false);
});

test("the default exec keeps the tail of an output over the cap and does not kill the program", async () => {
	const script = `process.stdout.write("a".repeat(${MAX_EXEC_OUTPUT + 1024 * 1024}) + "END", () => process.exit(0))`;
	const out = await defaultExec(process.execPath, ["-e", script], 60_000);
	assert.equal(out.code, 0);
	assert.equal(out.timedOut, false);
	assert.equal(out.stdout.length, MAX_EXEC_OUTPUT);
	assert.ok(out.stdout.endsWith("aEND"));
});
