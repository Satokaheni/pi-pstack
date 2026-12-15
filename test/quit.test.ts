// Pi quits while subagents work, or while a container run's work is still coming back to the host: the next start carries on.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { cores } from "../extensions/pstack/core.ts";
import type { EpicState } from "../extensions/pstack/epic.ts";
import type { Chosen } from "../extensions/pstack/isolation.ts";
import type { CommandResult, ToolOutput } from "../extensions/pstack/mechanics.ts";
import type { SubagentManager } from "../extensions/pstack/runner.ts";
import type { RunRecord } from "../extensions/pstack/runs.ts";
import { type PiLaunch, type Sandbox, SandboxPaused, type Tree } from "../extensions/pstack/sandbox.ts";
import { ALL_MODELS, dirs, freshDirs, readState, removeDirs, saveSmall, setup } from "./wiring-helpers.ts";

beforeEach(freshDirs);
after(removeDirs);

const OK: CommandResult = { code: 0, output: "ok", timedOut: false };
const runsPath = (): string => join(dirs.repo, ".pi", "pstack", "runs.json");
const records = (): RunRecord[] => (existsSync(runsPath()) ? JSON.parse(readFileSync(runsPath(), "utf8")) : []);
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The offer a session start runs in the background. */
const offered = (manager: SubagentManager) => [...cores().values()].find((c) => c.manager === manager)?.resuming;

/** A container over a fake volume. Shutting it down pauses every call still under way, as removing a container does. */
class VolumeContainer implements Sandbox {
	readonly mode = "container";
	readonly calls: string[] = [];
	readonly mainRoot = dirs.repo;
	lost = false;
	/** A finish or an export waits for this, as a long one does. */
	held: Promise<void> | undefined;
	/** What a finish says instead of applying. */
	refusal: string[] | undefined;
	private readonly starts = new Map<string, string>();
	private check(): void {
		if (this.lost) throw new SandboxPaused("the docker engine stopped answering (the sandbox is shut down)");
	}
	status(): string {
		return "isolated: docker";
	}
	async runCommand(): Promise<CommandResult> {
		this.check();
		return OK;
	}
	async git(args: string[]): Promise<ToolOutput> {
		this.check();
		return { stdout: args[0] === "rev-list" ? "1\n" : args[0] === "rev-parse" ? `${"c".repeat(40)}\n` : "", stderr: "" };
	}
	async createWorktree(_mainRoot: string, _label: string, id: string): Promise<Tree> {
		return { branch: `pstack/fix-it-${id}`, dir: `/work/trees/fix-it-${id}` };
	}
	async removeWorktree(): Promise<string | undefined> {
		return undefined;
	}
	async exportBranch(_mainRoot: string, tree: Tree, since?: string): Promise<void> {
		this.calls.push(`export ${tree.branch}${since ? " since its start" : ""}`);
		await this.held;
		this.check();
	}
	async launchPi(): Promise<PiLaunch> {
		throw new Error("FakeManager launches nothing");
	}
	async stopRun(): Promise<void> {}
	async seedEpic(): Promise<void> {}
	async syncEpic(): Promise<string[]> {
		this.check();
		return [];
	}
	toSandboxPath(hostPath: string): string {
		return hostPath;
	}
	async startInPlace(_mainRoot: string, _cwd: string, id: string): Promise<string> {
		this.starts.set(id, "a".repeat(40));
		return `/work/runs/${id}`;
	}
	async finishInPlace(_mainRoot: string, id: string): Promise<string[]> {
		this.calls.push(`finish ${id}`);
		await this.held;
		this.check();
		return this.refusal ?? [`Applied run ${id}'s changes to the checkout (1 file).`];
	}
	startOf(id: string): string | undefined {
		return this.starts.get(id);
	}
	checkoutOf(): string | undefined {
		return this.mainRoot;
	}
	adoptRun(id: string, start: string): void {
		this.calls.push(`adopt ${id}`);
		this.starts.set(id, start);
	}
	sessionFile(_mainRoot: string, runId: string): string {
		return `/work/.pstack/sessions/${runId}.jsonl`;
	}
	async sessionExists(): Promise<boolean> {
		return true;
	}
	async removeSession(_mainRoot: string, runId: string): Promise<void> {
		this.calls.push(`remove session ${runId}`);
	}
	async removeRun(runId: string): Promise<void> {
		this.calls.push(`remove run ${runId}`);
	}
	async shutdown(): Promise<void> {
		this.lost = true;
	}
}

/** A started session, in `container` when given, that records what it offers and answers Later. */
async function session(container?: VolumeContainer, sessionId = "test-session") {
	const asked: string[] = [];
	const w = setup(ALL_MODELS, OK, {
		model: "anthropic/claude-opus-5",
		ui: { select: async (title: string) => (asked.push(title), undefined) },
		deps: container ? { chooseSandbox: async () => ({ sandbox: container, status: "isolated: docker", engine: "docker" }) as Chosen } : {},
	});
	w.ctx.sessionManager.getSessionId = () => sessionId;
	await w.start();
	await offered(w.manager);
	return { ...w, asked };
}

const quit = async (w: { emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>; ctx: unknown }) => {
	await w.emit("session_shutdown", { reason: "quit" }, w.ctx);
	await tick();
};

// ---- an epic role ----

for (const place of ["plain", "container"] as const) {
	test(`quitting with an epic role running (${place}) leaves the epic as it was, and the next start offers the role`, async () => {
		const inContainer = place === "container";
		const trees = inContainer ? { worktree: "/work/trees/s1-a9", branch: "pstack/s1-a9" } : { worktree: dirs.wt, branch: "pstack/s1" };
		const isolation = (inContainer ? { isolation: "container", engine: "docker" } : {}) as Partial<EpicState>;
		const state = saveSmall({ stage: "code", base: "main", started: true, ...trees }, isolation);
		const first = await session(inContainer ? new VolumeContainer() : undefined);
		assert.match(await first.tool("task", { role: "code-writer", story: "s1", description: "code it", prompt: "p" }), /Started subagent a1 /);
		const before = readState(state.slug).stories.s1;
		assert.deepEqual(before.running, ["a1"]);
		if (!inContainer) {
			mkdirSync(join(dirs.repo, ".pi", "pstack", "sessions"), { recursive: true });
			writeFileSync(join(dirs.repo, ".pi", "pstack", "sessions", "a1.jsonl"), "{}\n");
		}
		await quit(first);
		assert.equal(records()[0].state, "cut-off");
		assert.deepEqual(readState(state.slug).stories.s1, before, "the quit is not the role's result: still running, no round and no lost run counted");

		const next = await session(inContainer ? new VolumeContainer() : undefined);
		assert.equal(next.asked.length, 1);
		assert.match(next.asked[0], /^code-writer · s1 · /);
		const after = readState(state.slug).stories.s1;
		assert.deepEqual(after.running, ["a1"]);
		assert.deepEqual(after.cutOff, ["a1"]);
		assert.equal(after.noResults, before.noResults);
		assert.equal(records()[0].state, "cut-off");
	});
}
