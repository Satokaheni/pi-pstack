// The effects the epic state machine asks for: test runs, PRs, issues, lessons, curator edits, and a dropped story's cleanup.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type HistoryEntry, recordEdit, takeBackEdit } from "./curator-history.ts";
import { lineDiff, proofSummary, resolveTestCommand, reviewSummary } from "./briefs.ts";
import { recordCheck, recordIssues, recordPr, recordTests, storyOf, storyTestCommand, type Effect, type EpicState, type Step, type StoryState } from "./epic.ts";
import { appendLessons } from "./lessons.ts";
import { prBody, type CommandResult, type OpenPrOptions, type ToolOutput } from "./mechanics.ts";
import { isForbiddenRemote } from "./orchestrator-mode.ts";
import type { PrStateFetcher } from "./pr-state.ts";
import type { CuratorResult, IssueDraft } from "./results.ts";
import { parseRole, type Role } from "./roles.ts";
import { isSandboxPaused, type Sandbox, SandboxPaused, type Tree } from "./sandbox.ts";
import { findStep } from "./steps.ts";
import { epicDir, lessonsFile } from "./store.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** Everything with a side effect outside the process, so tests can replace it. */
export interface OrchestratorDeps {
	home: string;
	now: () => number;
	runCommand: (command: string, cwd: string, timeoutMs: number) => Promise<CommandResult>;
	openPr: (opts: OpenPrOptions) => Promise<string>;
	/** git and gh, non-interactive with a 120 s timeout. Never rejects. */
	exec: (file: string, args: string[], cwd: string) => Promise<ToolOutput>;
	createWorktree: (cwd: string, label: string, id: string, base?: string) => Promise<Tree>;
	fetchPrState: PrStateFetcher;
}

/** The orchestrator's current state, read fresh at each step: other runs may change the epic while an effect waits. */
export interface EffectHost {
	epic(): EpicState | undefined;
	config(): WorkflowConfig;
	mainRoot(): string;
	auto(): boolean;
	ui(): ExtensionContext["ui"] | undefined;
	roles(): Map<string, Role>;
	/** Where agent-facing commands, git reads and worktrees run. */
	sandbox(): Sandbox;
	/** Why the epic's sandbox cannot be used now (a container epic with no container, say). Checked before every sandbox call. */
	sandboxProblem(): string | undefined;
	/** Saves the epic and returns notes for the orchestrator. `saved` is false when it refused (another window drives the epic). */
	commit(state: EpicState): { notes: string[]; saved: boolean };
	/** Why this window must not act for the epic now (another window drives it), asked afresh; undefined when it may. */
	elsewhere(): string | undefined;
}

/** A step that reaches outside pstack was stopped: another window drives the epic now. */
class EpicLost extends Error {}

/** What an effect does, for the line that says it was not done. */
function effectName(effect: Effect): string {
	switch (effect.type) {
		case "notify":
			return "a notice";
		case "lessons":
			return "Adding lessons";
		case "run-tests":
			return `Story ${effect.story}: its tests`;
		case "run-check":
			return `Story ${effect.story}: its ${effect.step} check`;
		case "open-pr":
			return `Story ${effect.story}: its PR`;
		case "curator-edits":
			return "The curator's edits";
		case "create-issues":
			return "The epic's issues";
	}
}

const TEST_TIMEOUT = 600_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const toolFailure = (out: ToolOutput): string | undefined => `${out.stderr}${out.stdout}`.trim() || out.error?.message;

/** Role settings the user chooses: a curator edit that changes one waits for the user's own Apply. */
const ROLE_SETTINGS = ["model", "thinking", "readonly", "kind", "skills"] as const;
const shown = (value: unknown): string => (Array.isArray(value) ? `[${value.join(", ")}]` : String(value ?? "unset"));

/** The role a curator edit would write, or why it may not be written. */
function checkEdit(role: string, content: string, target: string, current: Role): { role: Role; changes: string[] } | { error: string } {
	let proposed: Role | undefined;
	try {
		proposed = parseRole(content, target);
	} catch (error) {
		return { error: errorText(error) };
	}
	if (!proposed) return { error: "it has no frontmatter with a kind, so it is not a role file" };
	if (proposed.name !== role) return { error: `it renames the role to ${proposed.name}` };
	const changes = ROLE_SETTINGS.filter((key) => shown(current[key]) !== shown(proposed[key])).map((key) => `${key} ${shown(current[key])} → ${shown(proposed[key])}`);
	return { role: proposed, changes };
}

/** What the history records about an edit besides the files. */
interface EditMeta {
	role: string;
	epic?: string;
	why?: string;
}

interface PendingEdit extends EditMeta {
	target: string;
	packaged: string;
	content: string;
	changes: string;
}

export class Effects {
	/** run-tests, run-check and open-pr effects now running, as "story kind": the same one never runs twice at once. */
	private readonly inFlight = new Set<string>();
	/** Curator edits that change a role's settings, by role, until the user picks Apply. */
	private readonly pendingEdits = new Map<string, PendingEdit>();

	constructor(
		private readonly host: EffectHost,
		private readonly deps: OrchestratorDeps,
		private readonly pkgDir: string,
	) {}

	async apply(effects: Effect[]): Promise<string[]> {
		const lines: string[] = [];
		for (const [at, effect] of effects.entries()) {
			// Each effect may reach outside pstack: a window that lost the epic stops here and says what it left.
			const lost = effect.type === "notify" ? undefined : this.notDone();
			if (lost) {
				for (const left of effects.slice(at)) lines.push(left.type === "notify" ? left.text : `${effectName(left)}: ${lost}`);
				break;
			}
			switch (effect.type) {
				case "notify":
					lines.push(effect.text);
					break;
				case "lessons": {
					const file = lessonsFile(this.host.mainRoot());
					appendLessons(file, effect.entries);
					lines.push(`Added ${effect.entries.length} lesson(s) to ${file}.`);
					break;
				}
				case "run-tests":
					lines.push(...(await this.once(effect.story, "run-tests", () => this.runTests(effect.story))));
					break;
				case "run-check":
					lines.push(...(await this.once(effect.story, "run-check", () => this.runCheck(effect.story, effect.step))));
					break;
				case "open-pr":
					lines.push(...(await this.once(effect.story, "open-pr", () => this.openStoryPr(effect.story, effect.draft))));
					break;
				case "curator-edits":
					lines.push(...(await this.curatorEdits(effect.edits)));
					break;
				case "create-issues":
					lines.push(...(await this.createIssues(effect.epic, effect.stories)));
					break;
			}
		}
		return lines;
	}

	/** `not done: epic <name> is driven by another Pi window` when this window must not act for the epic now. */
	private notDone(): string | undefined {
		const away = this.host.elsewhere();
		return away && `not done: ${away}`;
	}

	/** Throws EpicLost before a step that reaches outside pstack, when another window drives the epic now. */
	private guard(): void {
		const lost = this.notDone();
		if (lost) throw new EpicLost(lost);
	}

	/** Saves a step and applies its effects. A refused save applies nothing: its effects came from a state that was not kept. */
	private async record(lines: string[], step: Step): Promise<string[]> {
		const { notes, saved } = this.host.commit(step.state);
		return saved ? [...lines, ...notes, ...(await this.apply(step.effects))] : [...lines, ...notes];
	}

	/** The pause text when `error` is SandboxPaused: nothing ran, so nothing is recorded. Undefined for any other error. */
	private pausedBy(error: unknown): string | undefined {
		return isSandboxPaused(error) ? (this.host.sandboxProblem() ?? error.message) : undefined;
	}

	private async once(story: string, kind: "run-tests" | "run-check" | "open-pr", work: () => Promise<string[]>): Promise<string[]> {
		const key = `${story} ${kind}`;
		if (this.inFlight.has(key)) return [`Story ${story}: ${kind === "run-tests" ? "its tests are" : kind === "run-check" ? "its check is" : "its PR is"} already being handled.`];
		this.inFlight.add(key);
		try {
			return await work();
		} finally {
			this.inFlight.delete(key);
		}
	}

	private async runTests(id: string): Promise<string[]> {
		let state = this.host.epic() as EpicState;
		const s = storyOf(state, id);
		if (!s) return [];
		// Not run, so still due: the epic resumes it.
		const paused = this.host.sandboxProblem();
		if (paused) return [`Story ${id}: its tests did not run: ${paused}`];
		const command = resolveTestCommand(this.host.config(), s, s.worktree, this.host.mainRoot());
		if (command && !storyTestCommand(s, this.host.config())) {
			// A detected command is kept, so a failing run counts a round instead of reading as "no test command".
			state = structuredClone(state);
			state.stories[id].testCommand = command;
			const kept = this.host.commit(state);
			if (!kept.saved) return [`Story ${id}: its tests: ${kept.notes.join(" ")}`];
		}
		let step: Step;
		let lead: string;
		// The Test Writer's command, or a detected one, is model-written text: the remote guard applies to it.
		const refused = command ? isForbiddenRemote(command) : undefined;
		if (refused) {
			lead = `Story ${id}: refused to run the test command \`${command}\`: ${refused}.`;
			step = recordTests(this.host.epic() as EpicState, this.host.config(), id, false, "", `the test command was refused: ${refused}`);
		} else if (!command || !s.worktree) {
			lead = s.worktree ? `Story ${id}: no test command could be found in ${s.worktree}.` : `Story ${id} has no worktree, so its tests cannot run.`;
			step = recordTests(this.host.epic() as EpicState, this.host.config(), id, false, "no test command");
		} else {
			const away = this.notDone();
			if (away) return [`Story ${id}: its tests: ${away}`];
			let run: CommandResult;
			try {
				run = await this.host.sandbox().runCommand(command, s.worktree, TEST_TIMEOUT);
			} catch (error) {
				const why = this.pausedBy(error);
				if (why) return [`Story ${id}: its tests did not run: ${why}`];
				throw error;
			}
			// The engine went away while they ran: the result says nothing about the code.
			const lost = this.host.sandboxProblem();
			if (lost) return [`Story ${id}: its tests did not run: ${lost}`];
			const passed = run.code === 0 && !run.timedOut;
			lead = `Story ${id}: \`${command}\` ${passed ? "passed" : run.timedOut ? "timed out after 10 minutes" : `failed (exit ${run.code})`}.`;
			step = recordTests(this.host.epic() as EpicState, this.host.config(), id, passed, run.output);
		}
		return this.record([lead], step);
	}

	/** Runs a check step's command from the epic's own steps in the story's worktree. Exit 0 passes; a timeout fails. */
	private async runCheck(id: string, stepId: string): Promise<string[]> {
		const epic = this.host.epic() as EpicState;
		const s = storyOf(epic, id);
		if (!s) return [];
		const paused = this.host.sandboxProblem();
		if (paused) return [`Story ${id}: its ${stepId} check did not run: ${paused}`];
		const command = findStep(epic.steps, stepId)?.command;
		const record = (passed: boolean, output: string, refused?: string) => recordCheck(this.host.epic() as EpicState, this.host.config(), id, passed, output, refused);
		let step: Step;
		let lead: string;
		const refused = command ? isForbiddenRemote(command) : undefined;
		if (refused) {
			lead = `Story ${id}: refused to run the ${stepId} command \`${command}\`: ${refused}.`;
			step = record(false, "", `the ${stepId} command was refused: ${refused}`);
		} else if (!command || !s.worktree) {
			lead = s.worktree ? `Story ${id}: the ${stepId} step has no command.` : `Story ${id} has no worktree, so its ${stepId} check cannot run.`;
			step = record(false, "", `no ${stepId} command`);
		} else {
			const away = this.notDone();
			if (away) return [`Story ${id}: its ${stepId} check: ${away}`];
			let run: CommandResult;
			let left: string | undefined;
			try {
				run = await this.host.sandbox().runCommand(command, s.worktree, TEST_TIMEOUT);
				// A check must not write files: they would block the push, or go out in the PR.
				left = run.code === 0 && !run.timedOut ? await this.dirtyProblem(s.worktree) : undefined;
			} catch (error) {
				const why = this.pausedBy(error);
				if (why) return [`Story ${id}: its ${stepId} check did not run: ${why}`];
				throw error;
			}
			const lost = this.host.sandboxProblem();
			if (lost) return [`Story ${id}: its ${stepId} check did not run: ${lost}`];
			const passed = run.code === 0 && !run.timedOut;
			lead = `Story ${id}: \`${command}\` ${left ? "exited 0 but left files behind" : passed ? "passed" : run.timedOut ? `timed out after ${TEST_TIMEOUT / 1000} s` : `failed (exit ${run.code})`}.`;
			const output = left ? `the check left files behind (${left}); a check must not write tracked or untracked files` : run.timedOut ? `timed out after ${TEST_TIMEOUT / 1000} s` : run.output;
			step = record(passed && !left, output);
		}
		return this.record([lead], step);
	}

	/**
	 * Creates the epic issue and one issue per story from the issue writer's drafts, links each story as a sub-issue of the
	 * epic, then records the numbers. Agents hold no credentials, so this is the one place issues are made.
	 */
	private async createIssues(epic: IssueDraft, stories: Record<string, IssueDraft>): Promise<string[]> {
		const root = this.host.mainRoot();
		const dir = mkdtempSync(join(tmpdir(), "pstack-issues-"));
		const urls: string[] = [];
		const create = async (draft: IssueDraft, file: string): Promise<number> => {
			this.guard();
			writeFileSync(join(dir, file), draft.body);
			const url = (await this.tool("gh", ["issue", "create", "--title", draft.title, "--body-file", join(dir, file)], root)).trim().split(/\r?\n/).at(-1) ?? "";
			const number = /\/issues\/(\d+)$/.exec(url)?.[1];
			if (!number) throw new Error(`gh issue create --title ${draft.title} printed no issue URL: ${url || "(nothing)"}`);
			urls.push(url);
			return Number(number);
		};
		let numbers: { epic: number; stories: Record<string, number> };
		try {
			const epicNumber = await create(epic, "epic.md");
			const made: Record<string, number> = {};
			const storyNumbers: number[] = [];
			// Story order puts dependencies first, so their numbers are known; the drafts' key order would put an id like "2" first.
			const state = this.host.epic() as EpicState;
			for (const id of state.order.filter((id) => Object.hasOwn(stories, id))) {
				const deps = (storyOf(state, id)?.spec.dependsOn ?? []).filter((dep) => made[dep] !== undefined);
				const links = [...deps.map((dep) => `Depends on #${made[dep]}`), `Part of #${epicNumber}`].join("\n");
				made[id] = await create({ ...stories[id], body: `${stories[id].body.trimEnd()}\n\n${links}\n` }, `${id}.md`);
				storyNumbers.push(made[id]);
			}
			// The sub-issue API takes the issue's id, which is not its number.
			const ids: string[] = [];
			for (const number of storyNumbers) {
				this.guard();
				const id = (await this.tool("gh", ["api", `repos/{owner}/{repo}/issues/${number}`, "--jq", ".id"], root)).trim();
				if (!/^\d+$/.test(id)) throw new Error(`gh api repos/{owner}/{repo}/issues/${number} --jq .id printed no issue id: ${id || "(nothing)"}`);
				ids.push(id);
			}
			for (const id of ids) {
				this.guard();
				await this.tool("gh", ["api", "--method", "POST", `repos/{owner}/{repo}/issues/${epicNumber}/sub_issues`, "-F", `sub_issue_id=${id}`], root);
			}
			numbers = { epic: epicNumber, stories: made };
		} catch (error) {
			const at = (this.host.epic() as EpicState).phase;
			const already = urls.length > 0 ? ` Already created: ${urls.join(", ")}. Ask the user to close them before ${at} runs again, or they are made twice.` : " No issue was created.";
			return [`The issues could not be created: ${errorText(error)} The epic stays at ${at}.${already}`];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		let step: Step;
		try {
			step = recordIssues(this.host.epic() as EpicState, this.host.config(), numbers.epic, numbers.stories);
		} catch (error) {
			return [`Created ${urls.join(", ")}, but did not record them: ${errorText(error)}`];
		}
		const lead = `Created the epic issue ${urls[0]} and ${urls.length - 1} story issue(s), linked as its sub-issues.`;
		return this.record([lead], step);
	}

	/** Runs git or gh and throws with its output when it fails. */
	private async tool(file: string, args: string[], cwd: string): Promise<string> {
		const out = await this.deps.exec(file, args, cwd);
		if (out.error) throw new Error(`${file} ${args.join(" ")} failed: ${`${out.stderr}${out.stdout}`.trim() || out.error.message}`);
		return out.stdout;
	}

	/**
	 * Why the story's worktree is not ready for tests, review, proof or a push: uncommitted changes, or no commit beyond
	 * the story's start. Nothing the extension writes lives in the worktree, so no path is ignored.
	 */
	async worktreeProblem(s: StoryState): Promise<string | undefined> {
		if (!s.worktree) return undefined;
		const dirty = await this.dirtyProblem(s.worktree);
		if (dirty) return dirty;
		const from = s.startSha ?? s.base;
		if (!from) return undefined;
		const ahead = await this.host.sandbox().git(["rev-list", "--count", `${from}..HEAD`], s.worktree);
		if (ahead.error) return `git rev-list failed in ${s.worktree}: ${toolFailure(ahead)}`;
		if (!(Number(ahead.stdout.trim()) > 0)) return `no commits beyond ${s.startSha ? "the story's start" : s.base}`;
		return undefined;
	}

	/** Uncommitted or untracked files in a worktree, or why git could not tell. */
	private async dirtyProblem(worktree: string): Promise<string | undefined> {
		const status = await this.host.sandbox().git(["status", "--porcelain"], worktree);
		if (status.error) return `git status failed in ${worktree}: ${toolFailure(status)}`;
		const files = status.stdout.split(/\r?\n/).map((line) => line.slice(3).trim()).filter(Boolean);
		if (files.length === 0) return undefined;
		const more = files.length > 20 ? ` and ${files.length - 20} more` : "";
		return `uncommitted changes in ${files.slice(0, 20).join(", ")}${more}`;
	}

	private async openStoryPr(id: string, draft: boolean): Promise<string[]> {
		const state = this.host.epic() as EpicState;
		const s = storyOf(state, id);
		if (!s) return [];
		if (!s.branch || !s.worktree || !s.base) return [`Story ${id} has no branch, so no PR was opened.`];
		const notPushed = (why: string) =>
			`Story ${id}: not pushed: ${why} A push first exports the story's branch from the sandbox, so its PR waits too. The story stays at ${s.stage}; once the epic can run, ask the user to type /story ${id} retry.`;
		const paused = this.host.sandboxProblem();
		if (paused) return [notPushed(paused)];
		// Never push a dirty tree, and never open a PR with nothing in it.
		let problem: string | undefined;
		try {
			problem = await this.worktreeProblem(s);
		} catch (error) {
			const why = this.pausedBy(error);
			if (why) return [notPushed(why)];
			throw error;
		}
		if (problem && draft) return [`Story ${id}: no draft PR: ${problem}.`];
		if (problem) {
			return [`Story ${id}: not pushed: ${problem}. The story stays at ${s.stage}. Have the work committed (or the stray files removed) in ${s.worktree}, then ask the user to type /story ${id} retry.`];
		}
		let url: string;
		const notes: string[] = [];
		try {
			this.guard();
			// The host repo's branch must be the tree's before anything is pushed from it.
			await this.host.sandbox().exportBranch(this.host.mainRoot(), { branch: s.branch, dir: s.worktree }, s.startSha);
			if (!s.prUrl) {
				const moved = await this.goneBase(id, s);
				if (moved) notes.push(moved);
			}
			if (s.prUrl && s.draft) {
				// The story already has a draft PR: push the new commits, and mark it ready when the story passed.
				// Credentialed calls run in the main checkout: linked worktrees share its refs, and a container story's tree is not on the host.
				this.guard();
				await this.tool("git", ["push", "--no-verify", "-u", "origin", `refs/heads/${s.branch}:refs/heads/${s.branch}`], this.host.mainRoot());
				if (!draft) {
					this.guard();
					await this.tool("gh", ["pr", "ready", s.prUrl], this.host.mainRoot());
				}
				url = s.prUrl;
			} else {
				const body = prBody(state, s, reviewSummary(s), proofSummary(s, join(epicDir(this.host.mainRoot(), state.slug), "proof", id)));
				this.guard();
				url = await this.deps.openPr({ cwd: this.host.mainRoot(), branch: s.branch, base: s.base as string, title: s.spec.title, body, draft });
			}
		} catch (error) {
			if (error instanceof EpicLost) return [...notes, `Story ${id}: its PR: ${error.message}`];
			const why = this.pausedBy(error);
			if (why) return [...notes, notPushed(why)];
			const retry = draft ? "" : ` Fix the cause (gh auth status, the origin remote), then ask the user to type /story ${id} retry.`;
			return [...notes, `Story ${id}: the ${draft ? "draft " : ""}PR could not be opened: ${errorText(error)} The story stays at ${s.stage}.${retry}`];
		}
		let step: Step;
		try {
			step = recordPr(this.host.epic() as EpicState, this.host.config(), id, url, draft);
		} catch (error) {
			// The story moved on (it was dropped, say) while the PR opened.
			return [`Story ${id}: opened ${url}, but did not record it: ${errorText(error)}`];
		}
		const lead = `Story ${id}: ${draft ? "draft PR" : "PR"} ${url} (base ${s.base}).`;
		return this.record([...notes, lead], step);
	}

	/**
	 * A stacked story's base is its dependency's branch. If the user merged that PR and deleted the branch, the remote no
	 * longer has it, and gh pr create would fail on every retry: the story moves to the default branch. `s` is updated too.
	 */
	private async goneBase(id: string, s: StoryState): Promise<string | undefined> {
		const state = this.host.epic() as EpicState;
		if (!s.base || !s.worktree || !s.spec.dependsOn.some((dep) => storyOf(state, dep)?.branch === s.base)) return undefined;
		const found = await this.deps.exec("git", ["ls-remote", "--exit-code", "--heads", "origin", s.base], this.host.mainRoot());
		// Exit 2 is "no such ref". Any other failure (no network, say) leaves the base alone; gh reports it.
		if ((found.error as { code?: unknown } | undefined)?.code !== 2) return undefined;
		const remote = await this.deps.exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], this.host.mainRoot());
		const fallback = remote.error ? "" : remote.stdout.trim().replace(/^origin\//, "");
		if (!fallback) return undefined;
		const gone = s.base;
		const next = structuredClone(state);
		next.stories[id].base = fallback;
		const moved = this.host.commit(next);
		// Not saved: the base stays, and the PR step's own check stops it.
		if (!moved.saved) return `Story ${id}: its base ${gone} is gone from the remote, but the new base was ${moved.notes.join(" ")}`;
		s.base = fallback;
		return `Story ${id}: its base ${gone} is gone from the remote (its PR was merged and the branch deleted, say), so its PR targets ${fallback}. It may list ${gone}'s commits until GitHub sees them in ${fallback}.`;
	}

	/** A new worktree for the story. A single dependency's branch is its base, else the default branch, fetched first. */
	async makeWorktree(id: string, s: StoryState, runId: string): Promise<{ branch: string; dir: string; base: string; start?: string; note?: string }> {
		const paused = this.host.sandboxProblem();
		if (paused) throw new SandboxPaused(paused);
		const state = this.host.epic() as EpicState;
		const root = this.host.mainRoot();
		let base: string;
		let startPoint: string;
		let note: string | undefined;
		const dep = s.spec.dependsOn.length === 1 ? storyOf(state, s.spec.dependsOn[0]) : undefined;
		if (dep?.branch) {
			base = dep.branch;
			startPoint = dep.branch;
		} else {
			const remote = await this.deps.exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root);
			const ref = remote.error ? "" : remote.stdout.trim();
			if (ref) {
				base = ref.replace(/^origin\//, "");
				startPoint = ref;
				// Picks up merged dependency PRs.
				const fetched = await this.deps.exec("git", ["fetch", "origin", base], root);
				if (fetched.error) note = `Could not fetch origin/${base}; branched story ${id} from the last known ${ref}.`;
			} else {
				const current = await this.deps.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], root);
				base = current.error ? "" : current.stdout.trim();
				if (!base || base === "HEAD") throw new Error("origin/HEAD is not set and the main checkout has no current branch, so the base branch is unknown");
				startPoint = base;
			}
		}
		const sandbox = this.host.sandbox();
		const made = await sandbox.createWorktree(root, `${id} ${state.name}`, runId, startPoint);
		const head = await sandbox.git(["rev-parse", "HEAD"], made.dir);
		const start = head.error ? undefined : head.stdout.trim() || undefined;
		return { ...made, base, start, note };
	}

	/** Brings the story's branch from its tree into the host repo. Returns why it could not, or undefined; throws SandboxPaused. */
	async exportBranch(id: string, s: StoryState): Promise<string | undefined> {
		if (!s.branch || !s.worktree) return undefined;
		const paused = this.host.sandboxProblem();
		if (paused) throw new SandboxPaused(paused);
		try {
			await this.host.sandbox().exportBranch(this.host.mainRoot(), { branch: s.branch, dir: s.worktree }, s.startSha);
			return undefined;
		} catch (error) {
			if (isSandboxPaused(error)) throw error;
			return `Story ${id}: could not export branch ${s.branch} to the host repo: ${errorText(error).replace(/[.\s]*$/, "")}. It is exported again before its push.`;
		}
	}

	/** Removes a worktree and its local branch that no run used. Returns what failed. */
	async removeWorktree(dir: string, branch: string): Promise<string[]> {
		const paused = this.host.sandboxProblem();
		if (paused) return [`Could not remove worktree ${dir}: ${paused}`];
		try {
			const failed = await this.host.sandbox().removeWorktree(this.host.mainRoot(), { branch, dir });
			return failed ? [failed] : [];
		} catch (error) {
			const why = this.pausedBy(error);
			if (why) return [`Could not remove worktree ${dir}: ${why}`];
			throw error;
		}
	}

	userAgentsDir(): string {
		return join(this.deps.home, ".pi", "agent", "pstack", "agents");
	}

	/**
	 * Shows each proposed role edit as a diff and writes it to the user copy on a yes (in auto mode, at once). An edit must parse
	 * as the same role. One that changes the role's settings is never applied here: it waits for the user's Apply in ask_user.
	 */
	private async curatorEdits(edits: CuratorResult["edits"]): Promise<string[]> {
		if (edits.length === 0) return ["The curator proposed no edits."];
		let roles = new Map<string, Role>();
		try {
			roles = this.host.roles();
		} catch {
			// diff against the package copy only
		}
		const lines: string[] = [];
		for (const edit of edits) {
			if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(edit.role)) {
				// A curator edit names a role and writes only that role's file: never workflow.json or any other path.
				lines.push(`Skipped a curator edit for "${edit.role}": unknown role, so nothing was written.`);
				continue;
			}
			const target = join(this.userAgentsDir(), `${edit.role}.md`);
			const packaged = join(this.pkgDir, "agents", `${edit.role}.md`);
			const inUse = roles.get(edit.role)?.source ?? (existsSync(packaged) ? packaged : undefined);
			const current = inUse ? readFileSync(inUse, "utf8") : "";
			let currentRole: Role | undefined;
			try {
				currentRole = roles.get(edit.role) ?? (inUse ? parseRole(current, inUse) : undefined);
			} catch {
				// a broken role file in use: the edit is checked against nothing
			}
			if (!currentRole) {
				lines.push(`Curator edit to ${edit.role}: not applied: unknown role (no role file defines ${edit.role}).`);
				continue;
			}
			const checked = checkEdit(edit.role, edit.content, target, currentRole);
			if ("error" in checked) {
				lines.push(`Curator edit to ${edit.role}: not applied: ${checked.error}.`);
				continue;
			}
			const ui = this.host.ui();
			if (checked.changes.length > 0) {
				lines.push(this.holdEdit(edit, target, packaged, checked.changes.join(", "), ui !== undefined));
				continue;
			}
			let accepted = this.host.auto();
			if (!accepted && ui) {
				await ui.editor(`Curator edit for ${edit.role} (- removed, + added). Close to answer.`, lineDiff(current, edit.content));
				accepted = await ui.confirm(`Apply the curator's edit to ${edit.role}?`, `It writes ${target}.`);
			}
			if (!accepted) {
				lines.push(`The curator's edit to ${edit.role} was not applied${ui ? " (the user said no)" : " (no UI to confirm it)"}.`);
				continue;
			}
			lines.push(this.writeRole(target, packaged, edit.content, { role: edit.role, epic: this.host.epic()?.slug, why: edit.why }));
		}
		return lines;
	}

	/** Saves a settings-changing edit for the user's decision, and says how to ask for it. */
	private holdEdit(edit: CuratorResult["edits"][number], target: string, packaged: string, changes: string, hasUI: boolean): string {
		const state = this.host.epic();
		const saved = state ? join(epicDir(this.host.mainRoot(), state.slug), "curator", `${edit.role}.md`) : undefined;
		if (saved) {
			mkdirSync(join(saved, ".."), { recursive: true });
			writeFileSync(saved, edit.content);
		}
		const where = saved ? ` The proposed file is ${saved}.` : "";
		if (!hasUI) return `Curator edit to ${edit.role} changes ${changes}; not applied: no UI to ask the user.${where}`;
		this.pendingEdits.set(edit.role, { target, packaged, content: edit.content, changes, role: edit.role, epic: state?.slug, why: edit.why });
		return `Curator edit to ${edit.role} changes ${changes}, so pstack did not apply it: model and role settings are the user's choice, in any mode. Ask the user with ask_user, after a rubber duck: the question "Apply the curator's edit to ${edit.role}?" with options exactly Apply, Skip. Apply writes ${target}.${where}`;
	}

	/**
	 * Records the edit in the curator history, then writes it. A history that cannot be written stops the write; a write that
	 * fails takes its entry back.
	 */
	private writeRole(target: string, packaged: string, content: string, meta: EditMeta): string {
		let entry: HistoryEntry;
		try {
			entry = recordEdit(this.deps.home, { role: meta.role, target, epic: meta.epic, why: meta.why, before: existsSync(target) ? readFileSync(target, "utf8") : null, after: content }, new Date(this.deps.now()));
		} catch (error) {
			return `The curator's edit to ${meta.role} was not applied: it could not be saved to the history first (${errorText(error)}), so ${target} is unchanged.`;
		}
		try {
			mkdirSync(this.userAgentsDir(), { recursive: true });
			if (!existsSync(target) && existsSync(packaged)) copyFileSync(packaged, target);
			writeFileSync(target, content);
		} catch (error) {
			try {
				// The user had no copy: one this write left behind would hide the packaged role.
				if (entry.before === null) rmSync(target, { force: true });
			} catch {
				// Nothing was written there.
			}
			takeBackEdit(this.deps.home, entry);
			return `The curator's edit to ${meta.role} was not applied: could not write ${target} (${errorText(error)}).`;
		}
		return `Applied the curator's edit to ${target}.`;
	}

	/** The line under the curator question: what Apply changes. Undefined when no edit to that role waits. */
	curatorNote(role: string): string | undefined {
		const pending = this.pendingEdits.get(role);
		return pending && `This edit changes ${pending.changes}. Apply writes ${pending.target}.`;
	}

	/** The user picked Apply for a held curator edit. */
	applyCuratorEdit(role: string): string[] {
		const pending = this.pendingEdits.get(role);
		if (!pending) return [`pstack holds no curator edit for ${role}, so nothing was applied.`];
		this.pendingEdits.delete(role);
		return [this.writeRole(pending.target, pending.packaged, pending.content, pending)];
	}

	/** A dropped story: closes its PR (keeping the remote branch) and issue, and removes its worktree and local branch. */
	async cleanupDropped(s: StoryState): Promise<string[]> {
		const root = this.host.mainRoot();
		const lines: string[] = [];
		const attempt = async (done: string, what: string, file: string, args: string[]) => {
			const lost = this.notDone();
			if (lost) {
				lines.push(`Did not ${what}: ${lost}`);
				return;
			}
			const out = await this.deps.exec(file, args, root);
			lines.push(out.error ? `Could not ${what}: ${`${out.stderr}${out.stdout}`.trim() || out.error.message}` : `${done}.`);
		};
		if (s.prUrl) await attempt(`Closed PR ${s.prUrl}`, `close PR ${s.prUrl}`, "gh", ["pr", "close", s.prUrl]);
		if (s.issue !== undefined) await attempt(`Closed issue #${s.issue}`, `close issue #${s.issue}`, "gh", ["issue", "close", String(s.issue), "--reason", "not planned"]);
		if (s.worktree && s.branch) {
			// Closing the PR and issue needs only the host; the worktree needs the sandbox.
			const paused = this.host.sandboxProblem();
			const lost = this.notDone();
			let failed: string | undefined;
			try {
				failed = lost ? `Did not remove worktree ${s.worktree}: ${lost}` : paused ? `Could not remove worktree ${s.worktree}: ${paused}` : await this.host.sandbox().removeWorktree(root, { branch: s.branch, dir: s.worktree });
			} catch (error) {
				const why = this.pausedBy(error);
				if (!why) throw error;
				failed = `Could not remove worktree ${s.worktree}: ${why}`;
			}
			lines.push(...(failed ? [failed] : [`Removed worktree ${s.worktree}.`, `Deleted local branch ${s.branch}.`]));
		}
		return lines;
	}
}
