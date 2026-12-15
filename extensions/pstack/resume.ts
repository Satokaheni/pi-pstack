// After a restart: the subagents Pi cut off are offered to the user to continue, dismiss or keep for later. Nothing is
// continued without a yes. The run journal keeps each saved run's record in runs.json as the run goes.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { formatElapsed } from "./dashboard.ts";
import type { EpicState } from "./epic.ts";
import type { ToolOutput } from "./mechanics.ts";
import { type Owner, ownerAlive, pidAlive } from "./owners.ts";
import type { RunJournal, SpawnOptions, SubagentRun } from "./runner.ts";
import {
	awaitsBringBack,
	canFollowUp,
	claimBringBack,
	claimDismissal,
	claimFollowUp,
	claimRun,
	cutOff,
	loadRuns,
	prune,
	type RecordState,
	releaseBringBack,
	releaseClaim,
	releaseFollowUp,
	type RunRecord,
	SANDBOX_SESSIONS_DIR,
	settleBringBack,
	unreadableRuns,
	updateReadableRuns,
} from "./runs.ts";
import { loadActiveEpic } from "./store.ts";
import type { Sandbox } from "./sandbox.ts";

export { canFollowUp };

export type Choice = "continue" | "dismiss" | "later";

const ALL: Choice[] = ["continue", "dismiss", "later"];
const LABELS: Record<Choice, string> = { continue: "Continue", dismiss: "Dismiss", later: "Later" };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The cut-off runs this window may offer: a role of the active epic when this window drives it, or an own run started
 * in this conversation. A duck is never offered: its question is gone with the process that asked it.
 */
export function offerable(
	runs: RunRecord[],
	view: { sessionId: string; epicSlug?: string; ownsEpic: boolean },
	alive: (o: Owner) => boolean,
): RunRecord[] {
	return cutOff(runs, alive).filter((r) =>
		r.kind === "own" ? r.origin === view.sessionId : r.kind === "role" && view.ownsEpic && view.epicSlug !== undefined && r.epic === view.epicSlug,
	);
}

/** The choices for a cut-off run: a role whose story has moved past the step it was on can only be dismissed or kept. */
export function choicesFor(run: RunRecord, state: EpicState | undefined): Choice[] {
	if (run.kind !== "role" || !state || run.story === undefined) return ALL;
	const story = Object.hasOwn(state.stories, run.story) ? state.stories[run.story] : undefined;
	return story && story.stage === run.stage ? ALL : ["dismiss", "later"];
}

/** `<agent> · <story or label> · <age> ago · last: <lastTool>` */
function offerTitle(run: RunRecord, now: number): string {
	const age = formatElapsed(Math.max(0, now - (run.endedAt ?? run.lastActivity)));
	return `${run.agent} · ${run.story ?? run.label} · ${age} ago · last: ${run.lastTool ?? "nothing yet"}`;
}

/** Asks about each run in turn, one select each. Esc, or no answer, keeps it for later. */
export async function askResume(
	ui: Pick<ExtensionUIContext, "select">,
	runs: RunRecord[],
	choices: (run: RunRecord) => Choice[] = () => ALL,
	now = Date.now(),
): Promise<Map<string, Choice>> {
	const answers = new Map<string, Choice>();
	for (const run of runs) {
		const options = choices(run);
		const picked = await ui.select(offerTitle(run, now), options.map((c) => LABELS[c]));
		answers.set(run.id, options.find((c) => LABELS[c] === picked) ?? "later");
	}
	return answers;
}

/** `2026-12-14 09:05 UTC` */
const utc = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The prompt a continued run gets. Pi answers a tool call the restart left without a result with an error result ("No
 * result provided"), so the run sees that call failed and needs no line about it.
 */
export function restartNote(at: number, worktree: string): string {
	return `You were interrupted by a restart at ${utc(at)}. Your earlier work is in this conversation and in ${worktree}. Check \`git status\` there before you continue, then carry on.`;
}

/** A run whose session and tree are in the container's volume. */
export function inContainer(run: RunRecord): boolean {
	return run.sandboxRunId !== undefined || path.posix.dirname(run.sessionFile) === SANDBOX_SESSIONS_DIR;
}

/** A run whose work pstack brings from the container's volume to the host when it ends: an own run that edits in place, or in a worktree. */
const bringsWorkBack = (run: RunRecord): boolean => run.kind === "own" && (run.sandboxRunId !== undefined || (run.worktree !== undefined && inContainer(run)));

/** What the record's state becomes when the run ends: Pi quitting cuts it off; only an explicit stop dismisses it. */
const endState = (run: SubagentRun): RecordState => (run.endReason === "quit" ? "cut-off" : run.endReason === "stopped" ? "dismissed" : "finished");

/**
 * Keeps each saved run's record in `<mainRoot>/.pi/pstack/runs.json`: added when it starts, its last tool as it works,
 * and its state when it ends, with bringBackPending when its work has yet to reach the host. `knownAgents` is read at each
 * write: a record of an agent it does not name is dropped. A runs.json that is there and cannot be read is never written
 * over (the write throws, and the runner logs it), so the cut-off records it holds are not lost.
 */
export function recordJournal(mainRoot: string, owner: Owner, knownAgents: () => Set<string>, now: () => number = Date.now): RunJournal {
	const change = (id: string, edit: (r: RunRecord) => RunRecord) => updateReadableRuns(mainRoot, knownAgents(), (runs) => runs.map((r) => (r.id === id ? edit(r) : r)));
	return {
		started(run: SubagentRun, options: SpawnOptions): void {
			const given = options.record;
			if (!given || !options.sessionFile) return;
			const fresh: RunRecord = {
				id: run.id,
				kind: given.kind,
				label: run.label,
				agent: run.agent,
				model: run.model,
				thinking: run.thinking,
				readonly: options.readonly,
				readonlyHelper: options.env?.PSTACK_READONLY_HELPER === "1",
				background: options.background,
				cwd: run.cwd,
				worktree: run.worktree,
				branch: run.branch,
				epic: given.epic,
				story: given.story,
				stage: given.stage,
				origin: given.origin,
				sessionFile: options.sessionFile,
				owner,
				state: "running",
				startedAt: run.startedAt,
				lastActivity: now(),
				sandboxRunId: given.sandboxRunId,
				sandboxStart: given.sandboxStart,
				checkout: given.checkout,
			};
			for (const key of Object.keys(fresh) as (keyof RunRecord)[]) if (fresh[key] === undefined) delete fresh[key];
			updateReadableRuns(mainRoot, knownAgents(), (runs) => {
				// A continued run keeps its first start and what its new start does not say. Its next end brings back what its last one did not.
				const earlier = runs.find((r) => r.id === run.id);
				const { endedAt: _ended, bringBackPending: _pending, ...kept } = earlier ?? ({} as Partial<RunRecord>);
				const next: RunRecord = { ...kept, ...fresh, startedAt: earlier?.startedAt ?? fresh.startedAt };
				return earlier ? runs.map((r) => (r === earlier ? next : r)) : [...runs, next];
			});
		},
		activity(run: SubagentRun): void {
			change(run.id, (r) => ({ ...r, lastActivity: now(), ...(run.activity ? { lastTool: run.activity } : {}) }));
		},
		ended(run: SubagentRun): void {
			const state = endState(run);
			change(run.id, (r) => ({ ...r, state, endedAt: run.endedAt ?? now(), ...(state !== "cut-off" && bringsWorkBack(r) ? { bringBackPending: true } : {}) }));
		},
	};
}

const fold = (p: string): string => {
	let resolved = path.resolve(p);
	try {
		resolved = realpathSync.native(resolved);
	} catch {
		// A folder that is gone is compared as written.
	}
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

type Exec = (file: string, args: string[], cwd: string) => Promise<ToolOutput>;

/** The main checkout and its linked worktrees, folded. Only the main checkout when git cannot list them. */
async function worktreesOf(mainRoot: string, exec: Exec): Promise<Set<string>> {
	const trees = new Set([fold(mainRoot)]);
	const listed = await exec("git", ["worktree", "list", "--porcelain"], mainRoot);
	if (!listed.error) for (const line of listed.stdout.split(/\r?\n/)) if (line.startsWith("worktree ")) trees.add(fold(line.slice("worktree ".length)));
	return trees;
}

/**
 * Why a container run's recorded checkout must not be used: runs.json can be written by an agent in plain mode, so the
 * checkout its changes apply to must be the main checkout or one of its linked worktrees.
 */
export async function checkoutProblem(mainRoot: string, checkout: string, exec: Exec): Promise<string | undefined> {
	return (await worktreesOf(mainRoot, exec)).has(fold(checkout)) ? undefined : "its recorded checkout is not a worktree of this repo";
}

/** Why a role must not work in the folders its record names, for the same reason: each must be in one of those checkouts. */
export async function folderProblem(mainRoot: string, folders: string[], exec: Exec): Promise<string | undefined> {
	const trees = [...(await worktreesOf(mainRoot, exec))];
	const inside = (folder: string) => trees.some((tree) => folder === tree || folder.startsWith(tree.endsWith(path.sep) ? tree : tree + path.sep));
	return folders.map(fold).every(inside) ? undefined : "its recorded folder is not in a worktree of this repo";
}

/**
 * Why a run cannot continue in `sandbox`: it ran somewhere else (the host or a container), or its saved session or its
 * folder is gone. Pi would start a blank run under the old id without the session, and exits on a folder that is gone.
 */
export async function placeProblem(run: RunRecord, sandbox: Sandbox, mainRoot: string): Promise<string | undefined> {
	const container = inContainer(run);
	if (container && sandbox.mode !== "container") return "it ran in a container, and this session runs agents on the host";
	if (!container && sandbox.mode !== "plain") return "it ran on the host, and this session runs agents in a container";
	let file: string;
	try {
		file = sandbox.sessionFile(mainRoot, run.id);
	} catch (error) {
		return errorText(error);
	}
	const same = container ? file === run.sessionFile : fold(file) === fold(run.sessionFile);
	if (!same) return `its saved session ${run.sessionFile} is not where this session keeps it`;
	if (!(await sandbox.sessionExists(mainRoot, run.id).catch(() => false))) return `its saved session ${run.sessionFile} is gone`;
	const folder = run.worktree ?? run.cwd;
	if (!container) {
		if (!existsSync(run.cwd) || !statSync(run.cwd).isDirectory()) return `its folder ${run.cwd} is gone`;
		return undefined;
	}
	// The container's own trees are in the volume; /src is the checkout itself.
	if (folder === "/src" || folder.startsWith("/src/")) return undefined;
	const there = await sandbox.git(["rev-parse", "--git-dir"], run.cwd).catch((error: unknown) => ({ stdout: "", stderr: "", error: error as Error }));
	return there.error ? `its folder ${run.cwd} is gone from the container's volume` : undefined;
}

/** What the resume flow needs of the orchestrator: the epic this window drives, and its cut-off roles. */
export interface RoleSide {
	readonly epic: EpicState | undefined;
	ownsEpic(): boolean;
	auto(): boolean;
	/** Undefined when the role run started again, else why not. `claim` takes the record for this window. */
	continueRole(record: RunRecord, claim: () => boolean): Promise<string | undefined>;
	/** Frees the steps of these cut-off runs; tells the orchestrator. */
	dismissRoles(ids: string[]): { notes: string[]; saved: boolean };
}

/** What bringing a container run's work to the host reported. `back` false: the work is still only in the volume. */
export interface BroughtBack {
	lines: string[];
	back: boolean;
}

export interface ResumeDeps {
	mainRoot: string;
	owner: Owner;
	knownAgents: () => Set<string>;
	/** The host: its session files are removed through it. */
	plain: Sandbox;
	/** The sandbox for the main session's own runs, once the choice under way is made, or why there is none. */
	ownSandbox: () => Promise<Sandbox | string>;
	roles: RoleSide;
	/**
	 * Starts an own run again: undefined on success, else why not. `claim` takes the record: true, or false or why not when
	 * it cannot. With `followUp`, its note is the run's only prompt and its label names the run.
	 */
	continueOwn(record: RunRecord, claim: () => boolean | string, followUp?: FollowUp): Promise<string | undefined>;
	/** Brings an own container run's work back to the host, once its record is checked. Never rejects. */
	bringBackOwn(record: RunRecord): Promise<BroughtBack>;
	/** Shows a message in the conversation, as a background run's report. */
	report(id: string, content: string): void;
	exec: (file: string, args: string[], cwd: string) => Promise<ToolOutput>;
	log: (line: string) => void;
	alive?: (o: Owner) => boolean;
	now?: () => number;
}

/** A message the main session sends to its finished run, and the label the run goes on under. */
export interface FollowUp {
	note: string;
	label: string;
}

type Ui = Pick<ExtensionUIContext, "select" | "notify">;

/** Which cut-off runs an offer covers: the epic's roles, this conversation's own runs, or both. */
export interface OfferScope {
	roles: boolean;
	own: boolean;
}

/** One core's cut-off runs: pruning the record, recovering the epic's roles, and the offer. */
export class Resume {
	private readonly alive: (o: Owner) => boolean;
	private readonly now: () => number;
	/** Pi is quitting: see close. */
	private closed = false;
	/** The startup offer has yet to look at which conversation is open: it covers one opened meanwhile too. */
	startupWaiting = false;
	/** The offer under way: a second one waits for it, so no run is asked about twice at once. */
	private queue: Promise<void> = Promise.resolve();

	constructor(private readonly deps: ResumeDeps) {
		this.now = deps.now ?? Date.now;
		this.alive = deps.alive ?? ((o) => ownerAlive(deps.mainRoot, o, this.now(), pidAlive));
	}

	/**
	 * Pi is quitting. The runs it cuts off are the next start's to offer: an offer still under way asks nothing more, and
	 * dismisses, continues and prunes nothing.
	 */
	close(): void {
		this.closed = true;
	}

	/**
	 * The records as runs.json has them now (an entry that does not load is logged and left out), or why they cannot be
	 * read: runs.json is there and unreadable, or a role file is malformed. Then nothing may be dismissed, since a run the
	 * record cannot show is not a finished run.
	 */
	private read(): { runs: RunRecord[] } | { problem: string } {
		let known: Set<string>;
		try {
			known = this.deps.knownAgents();
		} catch (error) {
			return { problem: errorText(error) };
		}
		const { runs, dropped } = loadRuns(this.deps.mainRoot, known);
		if (dropped.includes("runs.json")) return { problem: unreadableRuns(this.deps.mainRoot) };
		if (dropped.length > 0) this.deps.log(`pstack left these runs.json entries out: ${dropped.join(", ")}`);
		return { runs };
	}

	/** Every recorded run id, so a new run never takes one; none while the record cannot be read. */
	ids(): string[] {
		const read = this.read();
		return "runs" in read ? read.runs.map((r) => r.id) : [];
	}

	/**
	 * The epic's role runs that a restart (or a window that stopped) cut off: they wait for the user's choice. "unknown"
	 * when the record cannot be read: the epic then keeps every run it lists waiting, until the record can say.
	 */
	cutOffRoles(slug: string): Set<string> | "unknown" {
		const read = this.read();
		if ("problem" in read) return "unknown";
		return new Set(cutOff(read.runs, this.alive).filter((r) => r.kind === "role" && r.epic === slug).map((r) => r.id));
	}

	/**
	 * Marks these runs dismissed: only those still cut off, checked under the runs lock, so a run another window has taken
	 * meanwhile keeps its record. Throws, writing nothing, when the record cannot be read.
	 */
	markDismissed(ids: string[]): void {
		if (ids.length === 0) return;
		const at = this.now();
		updateReadableRuns(this.deps.mainRoot, this.deps.knownAgents(), (runs) =>
			runs.map((r) => (ids.includes(r.id) && cutOff([r], this.alive).length > 0 ? { ...r, state: "dismissed", endedAt: r.endedAt ?? at } : r)),
		);
	}

	/**
	 * Sends `message` to conversation `sessionId`'s finished own run `id`: the run continues its saved session under the
	 * same id, with the message as its only prompt, and reports as a background run does. The run passes the same checks as
	 * a continue after a restart. `description` names it; empty keeps its earlier label. Resolves to the label, or to why
	 * not (`Cannot follow up <id>: <reason>.`). A run that could not start is put back to finished: its answer still stands.
	 */
	async followUp(id: string, sessionId: string, message: string, description: string): Promise<{ label: string } | { refused: string }> {
		const why = (reason: string) => ({ refused: `Cannot follow up ${id}: ${reason.replace(/\.$/, "")}.` });
		const read = this.read();
		if ("problem" in read) return why(read.problem);
		const record = read.runs.find((r) => r.id === id);
		const refused = canFollowUp(record, sessionId, id, this.alive);
		if (refused !== undefined || !record) return why(refused ?? `no run ${id}`);
		const label = description.trim() || record.label || `follow-up to ${id}`;
		const { mainRoot, owner } = this.deps;
		let claimed = false;
		const claim = (): true | string => {
			const got = claimFollowUp(mainRoot, this.deps.knownAgents(), id, sessionId, owner, this.alive);
			if (typeof got === "string") return got;
			claimed = true;
			return true;
		};
		let failed: string | undefined;
		try {
			failed = await this.deps.continueOwn(record, claim, { note: message, label });
		} catch (error) {
			failed = why(errorText(error)).refused;
		}
		if (failed === undefined) return { label };
		if (claimed) {
			try {
				releaseFollowUp(mainRoot, this.deps.knownAgents(), id, owner);
			} catch (error) {
				this.deps.log(`pstack could not put run ${id} back to finished: ${errorText(error)}`);
			}
		}
		return { refused: failed };
	}

	/** The run's work has reached the host. Never throws: a record that cannot say so only has the work brought back again. */
	broughtBack(id: string): void {
		try {
			settleBringBack(this.deps.mainRoot, this.deps.knownAgents(), id);
		} catch (error) {
			this.deps.log(`pstack could not record that run ${id}'s work came back: ${errorText(error)}`);
		}
	}

	/** Brings back the work of a run this window took for that. One that fails goes back to its `earlier` owner, to be tried again. */
	private async bringBack(taken: RunRecord, earlier: Owner): Promise<BroughtBack> {
		const result = await this.deps.bringBackOwn(taken);
		if (result.back) this.broughtBack(taken.id);
		else {
			try {
				releaseBringBack(this.deps.mainRoot, this.deps.knownAgents(), taken.id, this.deps.owner, earlier);
			} catch (error) {
				// Still pending under this window, so the next start tries again.
				this.deps.log(`pstack could not hand back run ${taken.id}'s record: ${errorText(error)}`);
			}
		}
		return result;
	}

	/**
	 * Brings back the work of this conversation's runs that ended just before their Pi stopped, in a container session (the
	 * work is in the container's volume). Each reports as a background run does. One that fails waits for the next try.
	 */
	private async finishBringBacks(ui: Ui | undefined, sessionId: string): Promise<void> {
		const read = this.read();
		if ("problem" in read) return;
		const waiting = read.runs.filter((r) => awaitsBringBack(r, sessionId, this.alive));
		if (waiting.length === 0) return;
		const sandbox = await this.deps.ownSandbox();
		if (typeof sandbox === "string" || sandbox.mode !== "container") return;
		const { mainRoot, owner } = this.deps;
		for (const run of waiting) {
			if (this.closed) return;
			const taken = claimBringBack(mainRoot, this.deps.knownAgents(), run.id, sessionId, owner, this.alive);
			if (!taken) continue;
			const { lines, back } = await this.bringBack(taken, run.owner);
			if (back) {
				const ask = run.state === "finished" ? " Its report was not shown; to ask it for one, call task with followUp." : "";
				this.deps.report(run.id, [`Subagent ${run.id} "${run.label}" (${run.agent}) had ended when Pi quit, before its work came back. pstack has now finished that.${ask}`, "", ...lines].join("\n"));
			} else {
				this.deps.log(lines.join(" "));
				ui?.notify(lines.join("\n"), "warning");
			}
		}
	}

	/**
	 * The first session start of the process: once the session's sandbox is chosen, prunes the record, then offers. `open`
	 * gives the conversation open by then: the user may have gone to another one while the sandbox was being chosen.
	 */
	startup(open: () => { ui: Ui | undefined; id: string }): Promise<number | undefined> {
		this.startupWaiting = true;
		return this.serial(async () => {
			try {
				const sandbox = await this.deps.ownSandbox();
				await this.prune(typeof sandbox === "string" ? undefined : sandbox);
			} finally {
				this.startupWaiting = false;
			}
			const { ui, id } = open();
			return this.offerNow(ui, id, { roles: true, own: true });
		}, () => open().ui);
	}

	/**
	 * Offers the cut-off runs in `scope`: /resume-agents, a /resume to an earlier conversation, a takeover. Resolves to how
	 * many were asked about, or undefined when the offer failed or the record could not be read (the user was told so).
	 */
	offer(ui: Ui | undefined, sessionId: string, scope: OfferScope): Promise<number | undefined> {
		return this.serial(() => this.offerNow(ui, sessionId, scope), () => ui);
	}

	/** Runs one offer after the one under way. Never rejects: a failure is logged and shown, and resolves to undefined. */
	private serial(work: () => Promise<number | undefined>, ui: () => Ui | undefined): Promise<number | undefined> {
		const next = this.queue.then(work).catch((error) => {
			const line = `pstack could not offer the cut-off subagents: ${errorText(error).replace(/\.$/, "")}. Run /resume-agents to try again.`;
			this.deps.log(line);
			try {
				ui()?.notify(line, "warning");
			} catch {
				// Its session is gone; the log has it.
			}
			return undefined;
		});
		this.queue = next.then(() => undefined);
		return next;
	}

	/**
	 * Removes the records prune lets go, with their saved sessions: host files directly, container files (and the run's
	 * tree in the volume) through the container. A container record waits for a container session to remove it.
	 */
	private async prune(sandbox: Sandbox | undefined): Promise<void> {
		const { mainRoot } = this.deps;
		if (this.closed) return;
		const read = this.read();
		// An unreadable record prunes nothing; the offer says why.
		if ("problem" in read) return;
		const { remove } = prune(read.runs, this.now(), (slug) => epicDone(mainRoot, slug));
		const gone: string[] = [];
		for (const run of remove) {
			try {
				if (inContainer(run)) {
					if (sandbox?.mode !== "container") continue;
					await sandbox.removeSession(mainRoot, run.id);
					if (run.sandboxRunId) await sandbox.removeRun?.(run.sandboxRunId);
				} else await this.deps.plain.removeSession(mainRoot, run.id);
				if (run.sandboxRunId) {
					for (const ref of [`refs/pstack/runs/${run.sandboxRunId}`, `refs/pstack/unapplied/${run.sandboxRunId}`]) {
						await this.deps.exec("git", ["update-ref", "-d", ref], mainRoot);
					}
				}
				gone.push(run.id);
			} catch (error) {
				this.deps.log(`pstack could not prune run ${run.id}: ${errorText(error)}`);
			}
		}
		if (gone.length > 0) updateReadableRuns(mainRoot, this.deps.knownAgents(), (runs) => runs.filter((r) => !gone.includes(r.id)));
	}

	private async offerNow(ui: Ui | undefined, sessionId: string, scope: OfferScope): Promise<number | undefined> {
		const { roles } = this.deps;
		if (scope.own && !this.closed) await this.finishBringBacks(ui, sessionId);
		if (this.closed) return undefined;
		const read = this.read();
		if ("problem" in read) {
			// Fail closed: nothing is dismissed or pruned, and the epic keeps waiting on the runs it lists.
			const warning = `pstack could not read the run record: ${read.problem.replace(/\.$/, "")}. Cut-off subagents keep waiting and nothing is dismissed; run /resume-agents once it is fixed.`;
			this.deps.log(warning);
			ui?.notify(warning, "warning");
			return undefined;
		}
		const owns = roles.ownsEpic();
		const epic = roles.epic && roles.epic.phase !== "done" ? roles.epic : undefined;
		// A role of an epic whose state.json cannot be read, or that this window has not read since it was repaired, is not
		// known to be stale: it keeps its state, and is offered once the epic is loaded.
		const onDisk = loadActiveEpic(this.deps.mainRoot);
		const unread = new Set(onDisk.skipped);
		if (onDisk.epic && onDisk.epic.slug !== epic?.slug) unread.add(onDisk.epic.slug);
		let cut = cutOff(read.runs, this.alive).filter((r) => r.kind !== "role" || r.epic === undefined || !unread.has(r.epic));
		// A duck's question is gone with the process that asked it: it is dismissed, never offered.
		const notes: string[] = [];
		const stale = cut.filter((r) => r.kind === "duck").map((r) => r.id);
		if (scope.roles && owns && epic) {
			// Runs the epic kept waiting while the record could not be read, and that the record does not have: none can be
			// continued, so their steps are freed.
			const live = new Set(read.runs.filter((r) => r.state === "cut-off" || r.state === "running").map((r) => r.id));
			const orphans = cutOffIds(epic).filter((id) => !live.has(id));
			if (orphans.length > 0 && roles.dismissRoles(orphans).saved) {
				for (const id of orphans) ui?.notify(`pstack dismissed the cut-off run ${id}: runs.json has no record of it, so it cannot be continued.`, "warning");
			}
		}
		if (scope.roles) {
			for (const r of cut) {
				const why = r.kind === "role" ? unknownRole(r, epic, owns) : undefined;
				if (why === undefined) continue;
				notes.push(`pstack dismissed the cut-off ${r.agent} run ${r.id}: ${why}.`);
				stale.push(r.id);
			}
		}
		this.markDismissed(stale);
		for (const note of notes) ui?.notify(note, "warning");
		cut = cut.filter((r) => !stale.includes(r.id));
		const list = offerable(cut, { sessionId, epicSlug: epic?.slug, ownsEpic: owns }, this.alive).filter((r) => (r.kind === "role" ? scope.roles : scope.own));
		if (list.length === 0) return 0;
		const asked = list.filter((r) => r.kind === "own" || (ui !== undefined && !roles.auto()));
		const dismissed = list.filter((r) => r.kind === "role" && !asked.includes(r)).map((r) => r.id);
		// Without a UI, or in auto mode, the epic keeps moving: its cut-off roles are dismissed. Own runs wait for a UI.
		if (dismissed.length > 0 && roles.dismissRoles(dismissed).saved) this.markDismissed(dismissed);
		if (!ui || asked.length === 0) return 0;
		ui.notify(`pstack: ${asked.length} subagent${asked.length === 1 ? " was" : "s were"} cut off when Pi stopped.`, "info");
		const open: Pick<Ui, "select"> = { select: async (...question) => (this.closed ? undefined : ui.select(...question)) };
		const answers = await askResume(open, asked, (r) => choicesFor(r, roles.epic), this.now());
		for (const run of asked) await this.apply(ui, run, answers.get(run.id) ?? "later");
		return asked.length;
	}

	/** Carries out one choice. A continue that cannot start says why and offers dismiss instead. */
	private async apply(ui: Ui, run: RunRecord, choice: Choice): Promise<void> {
		if (choice === "later" || this.closed) return;
		if (choice === "continue") {
			let claimed = false;
			const claim = () => (claimed = !this.closed && claimRun(this.deps.mainRoot, this.deps.knownAgents(), run.id, this.deps.owner, this.alive) !== undefined);
			let refused: string | undefined;
			try {
				refused = run.kind === "role" ? await this.deps.roles.continueRole(run, claim) : await this.deps.continueOwn(run, claim);
			} catch (error) {
				refused = `Cannot continue ${run.id}: ${errorText(error).replace(/\.$/, "")}.`;
			}
			if (refused === undefined) {
				ui.notify(`pstack continued subagent ${run.id} "${run.label}".`, "info");
				return;
			}
			if (claimed) {
				try {
					releaseClaim(this.deps.mainRoot, this.deps.knownAgents(), run.id, this.deps.owner);
				} catch (error) {
					this.deps.log(`pstack could not put run ${run.id} back to cut off: ${errorText(error)}`);
				}
			}
			if (this.closed) return;
			const instead = await ui.select(refused, [LABELS.dismiss, LABELS.later]);
			if (instead !== LABELS.dismiss || this.closed) return;
		}
		await this.dismiss(ui, run);
	}

	private async dismiss(ui: Ui, run: RunRecord): Promise<void> {
		if (run.kind === "role") {
			const { notes, saved } = this.deps.roles.dismissRoles([run.id]);
			if (saved) this.markDismissed([run.id]);
			else ui.notify(notes.join("\n"), "warning");
			return;
		}
		// Taken before its work comes back: nothing is applied for a run another window continued while the user chose.
		const taken = claimDismissal(this.deps.mainRoot, this.deps.knownAgents(), run.id, this.deps.owner, this.alive, this.now());
		if (!taken) {
			ui.notify(`pstack did not dismiss ${run.id}: it is no longer cut off, since another Pi window took it.`, "warning");
			return;
		}
		if (!taken.sandboxRunId) return;
		const { lines } = await this.bringBack(taken, run.owner);
		ui.notify(lines.join("\n"), lines.some((l) => l.startsWith("Applied ")) ? "info" : "warning");
	}
}

/** The ids an epic waits on for the user's choice, its stories' included. */
export const cutOffIds = (state: EpicState): string[] => [...(state.cutOff ?? []), ...Object.values(state.stories).flatMap((s) => s.cutOff ?? [])];

/** True when the epic is done, or gone: its roles' records go. */
function epicDone(mainRoot: string, slug: string): boolean {
	try {
		const state = JSON.parse(readFileSync(path.join(mainRoot, ".pi", "pstack", "epics", slug, "state.json"), "utf8"));
		return state?.phase === "done";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/**
 * Why a cut-off role is dismissed instead of offered: its epic is not the active one, its story is not in it, or the epic
 * does not wait on it. Undefined when it may be offered, and for the active epic's roles while another window drives it.
 */
function unknownRole(run: RunRecord, epic: EpicState | undefined, owns: boolean): string | undefined {
	if (!epic || run.epic !== epic.slug) return `its epic ${run.epic ?? "(none)"} is not the active epic`;
	if (!owns) return undefined;
	const story = run.story === undefined ? undefined : Object.hasOwn(epic.stories, run.story) ? epic.stories[run.story] : null;
	if (story === null) return `its story ${run.story} is not in epic ${epic.slug}`;
	const track = story ?? epic;
	if (!track.cutOff?.includes(run.id)) return `epic ${epic.slug} does not wait on it`;
	return undefined;
}
