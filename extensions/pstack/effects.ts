// The effects the epic state machine asks for: test runs, PRs, lessons, curator edits, and a dropped story's cleanup.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lineDiff, proofSummary, resolveTestCommand, reviewSummary } from "./briefs.ts";
import { recordPr, recordTests, storyOf, storyTestCommand, type Effect, type EpicState, type Step, type StoryState } from "./epic.ts";
import { appendLessons } from "./lessons.ts";
import { prBody, type CommandResult, type OpenPrOptions, type ToolOutput } from "./mechanics.ts";
import type { PrStateFetcher } from "./pr-state.ts";
import type { CuratorResult } from "./results.ts";
import type { Role } from "./roles.ts";
import { lessonsFile } from "./store.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** Everything with a side effect outside the process, so tests can replace it. */
export interface OrchestratorDeps {
	home: string;
	now: () => number;
	runCommand: (command: string, cwd: string, timeoutMs: number) => Promise<CommandResult>;
	openPr: (opts: OpenPrOptions) => Promise<string>;
	/** git and gh, non-interactive with a 120 s timeout. Never rejects. */
	exec: (file: string, args: string[], cwd: string) => Promise<ToolOutput>;
	createWorktree: (cwd: string, label: string, id: string, base?: string) => { branch: string; dir: string };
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
	/** Saves the epic and returns notes for the orchestrator. */
	commit(state: EpicState): string[];
}

const TEST_TIMEOUT = 600_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Effects {
	constructor(
		private readonly host: EffectHost,
		private readonly deps: OrchestratorDeps,
		private readonly pkgDir: string,
	) {}

	async apply(effects: Effect[]): Promise<string[]> {
		const lines: string[] = [];
		for (const effect of effects) {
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
					lines.push(...(await this.runTests(effect.story)));
					break;
				case "open-pr":
					lines.push(...(await this.openStoryPr(effect.story, effect.draft)));
					break;
				case "curator-edits":
					lines.push(...(await this.curatorEdits(effect.edits)));
					break;
			}
		}
		return lines;
	}

	private async runTests(id: string): Promise<string[]> {
		let state = this.host.epic() as EpicState;
		const s = storyOf(state, id);
		if (!s) return [];
		const command = resolveTestCommand(this.host.config(), s, s.worktree);
		if (command && !storyTestCommand(s, this.host.config())) {
			// A detected command is kept, so a failing run counts a round instead of reading as "no test command".
			state = structuredClone(state);
			state.stories[id].testCommand = command;
			this.host.commit(state);
		}
		let step: Step;
		let lead: string;
		if (!command || !s.worktree) {
			lead = s.worktree ? `Story ${id}: no test command could be found in ${s.worktree}.` : `Story ${id} has no worktree, so its tests cannot run.`;
			step = recordTests(this.host.epic() as EpicState, this.host.config(), id, false, "no test command");
		} else {
			const run = await this.deps.runCommand(command, s.worktree, TEST_TIMEOUT);
			const passed = run.code === 0 && !run.timedOut;
			lead = `Story ${id}: \`${command}\` ${passed ? "passed" : run.timedOut ? "timed out after 10 minutes" : `failed (exit ${run.code})`}.`;
			step = recordTests(this.host.epic() as EpicState, this.host.config(), id, passed, run.output);
		}
		return [lead, ...this.host.commit(step.state), ...(await this.apply(step.effects))];
	}

	/** Runs git or gh and throws with its output when it fails. */
	private async tool(file: string, args: string[], cwd: string): Promise<string> {
		const out = await this.deps.exec(file, args, cwd);
		if (out.error) throw new Error(`${file} ${args.join(" ")} failed: ${`${out.stderr}${out.stdout}`.trim() || out.error.message}`);
		return out.stdout;
	}

	private async openStoryPr(id: string, draft: boolean): Promise<string[]> {
		const state = this.host.epic() as EpicState;
		const s = storyOf(state, id);
		if (!s) return [];
		if (!s.branch || !s.worktree || !s.base) return [`Story ${id} has no branch, so no PR was opened.`];
		let url: string;
		try {
			if (s.prUrl && s.draft) {
				// The story already has a draft PR: push the new commits, and mark it ready when the story passed.
				await this.tool("git", ["push", "-u", "origin", s.branch], s.worktree);
				if (!draft) await this.tool("gh", ["pr", "ready", s.prUrl], s.worktree);
				url = s.prUrl;
			} else {
				const body = prBody(state, s, reviewSummary(s), proofSummary(s));
				url = await this.deps.openPr({ cwd: s.worktree, branch: s.branch, base: s.base, title: s.spec.title, body, draft });
			}
		} catch (error) {
			const retry = draft ? "" : " Fix the cause (gh auth status, the origin remote), then restart Pi: it tries again for stories at pr.";
			return [`Story ${id}: the ${draft ? "draft " : ""}PR could not be opened: ${errorText(error)} The story stays at ${s.stage}.${retry}`];
		}
		let step: Step;
		try {
			step = recordPr(this.host.epic() as EpicState, this.host.config(), id, url, draft);
		} catch (error) {
			// The story moved on (it was dropped, say) while the PR opened.
			return [`Story ${id}: opened ${url}, but did not record it: ${errorText(error)}`];
		}
		const lead = `Story ${id}: ${draft ? "draft PR" : "PR"} ${url} (base ${s.base}).`;
		return [lead, ...this.host.commit(step.state), ...(await this.apply(step.effects))];
	}

	userAgentsDir(): string {
		return join(this.deps.home, ".pi", "agent", "pstack", "agents");
	}

	/** Shows each proposed role edit as a diff and writes it to the user copy on a yes (in auto mode, at once). */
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
				lines.push(`Skipped a curator edit for "${edit.role}": that is not a role name.`);
				continue;
			}
			const target = join(this.userAgentsDir(), `${edit.role}.md`);
			const packaged = join(this.pkgDir, "agents", `${edit.role}.md`);
			const inUse = roles.get(edit.role)?.source ?? (existsSync(packaged) ? packaged : undefined);
			const current = inUse ? readFileSync(inUse, "utf8") : "";
			const ui = this.host.ui();
			let accepted = this.host.auto();
			if (!accepted && ui) {
				await ui.editor(`Curator edit for ${edit.role} (- removed, + added). Close to answer.`, lineDiff(current, edit.content));
				accepted = await ui.confirm(`Apply the curator's edit to ${edit.role}?`, `It writes ${target}.`);
			}
			if (!accepted) {
				lines.push(`The curator's edit to ${edit.role} was not applied${ui ? " (the user said no)" : " (no UI to confirm it)"}.`);
				continue;
			}
			mkdirSync(this.userAgentsDir(), { recursive: true });
			if (!existsSync(target) && existsSync(packaged)) copyFileSync(packaged, target);
			writeFileSync(target, edit.content);
			lines.push(`Applied the curator's edit to ${target}.`);
		}
		return lines;
	}

	/** A dropped story: closes its PR (keeping the remote branch) and issue, and removes its worktree and local branch. */
	async cleanupDropped(s: StoryState): Promise<string[]> {
		const root = this.host.mainRoot();
		const lines: string[] = [];
		const attempt = async (done: string, what: string, file: string, args: string[]) => {
			const out = await this.deps.exec(file, args, root);
			lines.push(out.error ? `Could not ${what}: ${`${out.stderr}${out.stdout}`.trim() || out.error.message}` : `${done}.`);
		};
		if (s.prUrl) await attempt(`Closed PR ${s.prUrl}`, `close PR ${s.prUrl}`, "gh", ["pr", "close", s.prUrl]);
		if (s.issue !== undefined) await attempt(`Closed issue #${s.issue}`, `close issue #${s.issue}`, "gh", ["issue", "close", String(s.issue), "--reason", "not planned"]);
		if (s.worktree) await attempt(`Removed worktree ${s.worktree}`, `remove worktree ${s.worktree}`, "git", ["worktree", "remove", "--force", s.worktree]);
		if (s.branch) await attempt(`Deleted local branch ${s.branch}`, `delete local branch ${s.branch}`, "git", ["branch", "-D", s.branch]);
		return lines;
	}
}
