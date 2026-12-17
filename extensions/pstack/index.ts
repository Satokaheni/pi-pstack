import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	type BashSpawnContext,
	createBashToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	AGENTS_KEY,
	DASHBOARD_LAYOUTS,
	type DashboardLayout,
	defaultLayout,
	type EpicView,
	formatCost,
	formatElapsed,
	mountDashboard,
	type TodoItem,
} from "./dashboard.ts";
import { type Core, cores, PiLink, processOwner } from "./core.ts";
import { SESSION } from "./container.ts";
import { HerdrBlocked, isHerdrBlocked } from "./herdr.ts";
import { workflowBrief } from "./briefs.ts";
import { historyLine, listHistory, undoEdit } from "./curator-history.ts";
import { captureUserConfig, emptyGhConfigDir, withoutCredentials } from "./credentials.ts";
import { curatorQuestionRole, DUCK_ROLE, Ducks, isPlanQuestion } from "./duck.ts";
import { limitOf } from "./epic.ts";
import { waitingOnMerge } from "./epic-stories.ts";
import type { OrchestratorDeps } from "./effects.ts";
import { chooseSandbox } from "./isolation.ts";
import { openPr, pushContextFor, runCommand, runTool } from "./mechanics.ts";
import { EFFORTS, type Effort, resolveModel, shortModel } from "./models.ts";
import { type Board, planPending } from "./next.ts";
import { changeNotes, NOTES_ENTRY, notesOf, notesText, withNotesAfterCut } from "./notes.ts";
import { Orchestrator } from "./orchestrator.ts";
import { HEARTBEAT_MS, startHeartbeat } from "./owners.ts";
import { epicLeft, storyLeft } from "./epic-estimate.ts";
import { leftText, type Range, runLeft, Timings } from "./estimate.ts";
import { limitsFromEnv, RepeatCalls } from "./guards.ts";
import { isForbiddenRemote, isForbiddenTool, ORCHESTRATOR_TOOLS, REFUSED_WHEN_ISOLATED, restrictedTools, toolBlocked } from "./orchestrator-mode.ts";
import { ghPrState, watchPrStates } from "./pr-state.ts";
import { type BroughtBack, checkoutProblem, type FollowUp, inContainer, placeProblem, recordJournal, restartNote, Resume } from "./resume.ts";
import { cloneLinksAsFiles, finishedReport, keepReport, limitedTools, localPaths, nextStep, type ReadPlaces, readRefusal, saveReport, WEB_PACKAGE, WEB_TOOLS, withNotes } from "./research.ts";
import { schemaForResult } from "./results.ts";
import { configDirs, loadRoles } from "./roles.ts";
import { createWorktree, SubagentManager, type SubagentRun } from "./runner.ts";
import { type RunRecord, savesRuns } from "./runs.ts";
import { isSandboxPaused, notBroughtBack, PlainSandbox, type Sandbox, type Tree } from "./sandbox.ts";
import { asToolContainer, bashOperations, containerGrep, containerPath, findOperations, lsOperations, readOperations, resolveToolPath, type ToolContainer } from "./sandbox-tools.ts";
import { counterFor, FAILING_KINDS, findStep, isResultKind, replanTargets, type ResultKind, type Step, type Steps } from "./steps.ts";
import { checkoutRoot, ensureExcluded, mainCheckoutRoot } from "./store.ts";
import { DEFAULT_WORKFLOW, DUCK_STAGE, EPIC_PAUSED, loadWorkflow } from "./workflow.ts";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ADAPTER = path.join(PKG_DIR, "docs", "harness", "pi.md");
const MODEL_RULES = [
	path.join(os.homedir(), ".pi", "agent", "pstack-models.md"),
	path.join(os.homedir(), ".claude", "rules", "pstack-models.md"),
];
const MAX_DEPTH = 3;
const REPORT_CAP = 48 * 1024;
const REMOTE_REASON = "pstack never merges PRs or deletes remote branches; the user does that.";
const ROLE_HELPER_REASON =
	"A role subagent's task starts only a read-only helper, in this worktree, on the role's own model: it takes no model, role or worktree. Do the writing yourself.";
const POWERSHELL_REASON = "use bash: in an isolated session the shell runs in a Linux container";
const OLD_CORE_REASON = "this session's orchestrator was made by an older pstack that cannot say where its tools run; restart Pi to use them";
/** The task parameters a follow-up leaves unset: the run keeps its own agent, model, flags and folder. */
const FOLLOW_UP_UNSET = ["role", "story", "subagent_type", "model", "readonly", "worktree", "base_branch", "cwd"] as const;
const OLD_SANDBOX_REASON = "this session's container was made by an older pstack that cannot run a task in place; restart Pi, or give the task worktree: true";
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const HELPER_REASON =
	"You are a read-only helper: you keep only read-only tools, and bash cannot change files. Report what you found; the orchestrator delegates changes.";

const AGENTS_DIR = path.join(PKG_DIR, "agents");
/** What a subagent is told after a /reload restarts it at a safe break, continuing its session. */
const REFRESH_NOTE = "Your skills, agent instructions or project context were updated. Carry on from where you were.";

interface PackagedAgent {
	/** Its file without the frontmatter. */
	prompt: string;
	/** The only tools its subagent gets besides report_step; undefined when its file names none. */
	tools?: string[];
}

function readAgent(name: string): PackagedAgent {
	const file = fs.readFileSync(path.join(AGENTS_DIR, `${name}.md`), "utf8");
	return { prompt: file.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim(), tools: limitedTools(file) };
}

function loadAgents(): Map<string, PackagedAgent> {
	const agents = new Map<string, PackagedAgent>();
	for (const file of fs.existsSync(AGENTS_DIR) ? fs.readdirSync(AGENTS_DIR) : []) {
		if (!file.endsWith(".md")) continue;
		try {
			agents.set(file.slice(0, -3), readAgent(file.slice(0, -3)));
		} catch {
			// An unreadable file defines no agent. A throw here would unload pstack, and a helper's limits with it.
		}
	}
	return agents;
}

/**
 * An own typed run's prompt as its agent file says now, for a refresh. A file gone or unreadable keeps the run's prompt
 * (undefined), with a warning in the log.
 */
function agentSource(id: string, name: string, link: PiLink | undefined): () => string | undefined {
	return () => {
		try {
			return readAgent(name).prompt;
		} catch (error) {
			link?.log(`pstack: run ${id} keeps its ${name} prompt; its agent file could not be read again: ${errorText(error)}`);
			return undefined;
		}
	};
}

function modelRules(): { file: string; text: string } | undefined {
	for (const file of MODEL_RULES) {
		if (fs.existsSync(file)) return { file, text: fs.readFileSync(file, "utf8").trim() };
	}
	return undefined;
}

/** The run's outcome, and `output` as its report. */
function reportOf(run: SubagentRun, output: string): string {
	const elapsed = formatElapsed((run.endedAt ?? Date.now()) - run.startedAt);
	const lines = [
		`Subagent ${run.id} "${run.label}" (${run.agent}) is ${run.status} after ${elapsed}, ${run.turns} turns, ${formatCost(run.cost)}, model ${shortModel(run.model, run.thinking) || "default"}.`,
	];
	if (run.modelNote) lines.push(run.modelNote);
	if (run.worktree) lines.push(`Worktree: ${run.worktree} on branch ${run.branch}.`);
	if (run.prUrl) lines.push(`PR: ${run.prUrl}`);
	if (run.status === "failed" || run.status === "stopped") {
		if (run.error) lines.push(`Error: ${run.error}`);
		if (run.stderr.trim()) lines.push(`stderr (tail):\n${run.stderr.trim().slice(-2000)}`);
	}
	lines.push("", "Report:", output);
	return lines.join("\n");
}

/** For the user: the run's whole report. */
const wholeReport = (run: SubagentRun): string => reportOf(run, run.output || "(no report)");

/** For an agent: a long report is cut, and the rest is in a file under `root` (a temp folder without one). */
function report(run: SubagentRun, root: string | undefined): string {
	if (run.output.length <= REPORT_CAP) return wholeReport(run);
	let rest: string;
	try {
		rest = `The whole report is in ${keepReport(root, run.id, run.output)}; read the rest there if you need it.`;
	} catch (error) {
		rest = `The rest could not be saved: ${errorText(error)}`;
	}
	const count = (n: number) => n.toLocaleString("en-US");
	return reportOf(run, `${run.output.slice(0, REPORT_CAP)}\n[pstack: this is the first ${count(REPORT_CAP)} of ${count(run.output.length)} characters. ${rest}]`);
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * For a worktree run in a container: when it ends, its branch is fetched into the host repo as pstack/<name>, through the
 * bundle flow. Returns what that adds to the run's report, and whether the branch got there. `fromHead` false: a run
 * continued after a restart, whose start was in the process that stopped; its bundle brings the whole branch, whose base
 * the host has.
 */
async function exportOnEnd(sandbox: Sandbox, mainRoot: string, tree: Tree, fromHead = true): Promise<() => Promise<BroughtBack>> {
	// From the commit the tree started at, which the host has: the bundle holds only the run's own commits.
	const head = fromHead ? await sandbox.git(["rev-parse", "HEAD"], tree.dir).catch(() => undefined) : undefined;
	const since = head && !head.error && SHA.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
	return async () => {
		try {
			// A run that committed nothing has no branch to bring: its tree is still at the commit it started from.
			const count = since ? await sandbox.git(["rev-list", "--count", `${since}..HEAD`], tree.dir) : undefined;
			if (count && !count.error && count.stdout.trim() === "0") {
				const status = await sandbox.git(["status", "--porcelain"], tree.dir);
				const dirty = !status.error && status.stdout.trim() !== "";
				return { back: true, lines: [`Branch ${tree.branch} made no commits, so there is nothing to bring to the host repo.${dirty ? ` Its uncommitted edits stay in the container's volume at ${tree.dir}.` : ""}`] };
			}
			await sandbox.exportBranch(mainRoot, tree, since);
			return { back: true, lines: [`Branch ${tree.branch} is in the host repo.`] };
		} catch (error) {
			const where = `it is in the container's volume at ${tree.dir}`;
			if (isSandboxPaused(error)) return { back: false, lines: [`${error.message}. Branch ${tree.branch} was not brought to the host repo; ${where}.`] };
			return { back: false, lines: [`Could not bring branch ${tree.branch} to the host repo: ${errorText(error)}. ${where[0].toUpperCase()}${where.slice(1)}.`] };
		}
	};
}

/** A container in-place run's record, enough to continue it: its id in the volume, its start and the host checkout. */
export interface InPlaceRecord {
	sandboxRunId: string;
	sandboxStart: string;
	checkout: string;
}

/**
 * Where a container in-place run works, and what brings its changes back to the checkout when it ends. A new run gets an
 * id of its own in the volume, which outlives the session and its run ids, and a tree made from the checkout. A continued
 * run works on in its own tree from its recorded `cwd`: startInPlace is never called for it, since it deletes the run's
 * refs. A sandbox that does not know the run (a new process) adopts its recorded start and checkout; one that does keeps
 * its own, which is as new or newer. Once a finish has applied, the host's record of it wins over either.
 */
export async function inPlaceRun(
	sandbox: Sandbox,
	root: string,
	cwd: string,
	id: string,
	continued?: InPlaceRecord,
): Promise<{ runCwd: string; sandboxRunId: string; bringBack: () => Promise<BroughtBack> }> {
	const start = sandbox.startInPlace?.bind(sandbox);
	const finish = sandbox.finishInPlace?.bind(sandbox);
	if (!start || !finish) throw new Error(OLD_SANDBOX_REASON);
	let runId: string;
	let runCwd: string;
	if (continued === undefined) {
		runId = `${id}-${randomBytes(4).toString("hex")}`;
		runCwd = await start(root, cwd, runId);
	} else {
		runId = continued.sandboxRunId;
		const tree = `/work/runs/${runId}`;
		if (cwd !== tree && !cwd.startsWith(`${tree}/`)) throw new Error(`${cwd} is not in run ${runId}'s tree`);
		if (sandbox.startOf?.(runId) === undefined) {
			if (!sandbox.adoptRun) throw new Error(OLD_SANDBOX_REASON);
			sandbox.adoptRun(runId, continued.sandboxStart, continued.checkout);
		}
		runCwd = cwd;
	}
	const bringBack = async () => {
		try {
			const lines = await finish(root, runId);
			return { back: !lines.some((line) => line.startsWith(notBroughtBack(runId))), lines };
		} catch (error) {
			if (isSandboxPaused(error)) return { back: false, lines: [error.message] };
			return { back: false, lines: [`${notBroughtBack(runId)}: ${errorText(error)}. Its work is in the volume at /work/runs/${runId}.`] };
		}
	};
	return { runCwd, sandboxRunId: runId, bringBack };
}

/** What the main session can do with its own run that a limit stopped. `saved`: its conversation is, so it can go on. */
const afterLimit = (id: string, saved: boolean): string =>
	saved
		? `pstack: its conversation is saved. If it was getting somewhere, call task with followUp "${id}" to let it go on or to ask for what it has; it then gets the full limits again. If it was going round in circles, start a new task that is smaller or clearer instead.`
		: "pstack: if its work is still needed, start a new task that is smaller or clearer.";

/**
 * A run's report, with what came back to the host once it ended (done, failed or stopped); its record then says so.
 * `answer`: the run answered a follow-up.
 */
async function reportWith(core: Core | undefined, finished: SubagentRun, bringBack?: () => Promise<BroughtBack>, answer = false): Promise<string> {
	// Only the main session, which has a core, has save_report.
	const next = core ? (finished.limited ? afterLimit(finished.id, core.resume !== undefined) : nextStep(finished, answer)) : undefined;
	const shown = report(finished, core?.key);
	const ending = next ? ["", next] : [];
	if (!bringBack) return [shown, ...ending].join("\n");
	const { lines, back } = await bringBack();
	// A core made by an older pstack (before a /reload) records no work that is still coming back.
	if (back) core?.resume?.broughtBack?.(finished.id);
	return [shown, "", ...lines, ...ending].join("\n");
}

/** Shows a subagent's report in whichever session is live now. */
function sendReport(link: PiLink | undefined, id: string, content: string): void {
	link?.call("a subagent report", (live) =>
		live.sendMessage({ customType: "pstack-subagent", content, display: true, details: { id } }, { triggerTurn: true, deliverAs: "followUp" }),
	);
}

/** A background run's report goes to whichever session is live when it ends. */
function reportWhenDone(core: Core | undefined, run: SubagentRun, bringBack?: () => Promise<BroughtBack>, answer = false): void {
	void run.done.then((finished) => reportWith(core, finished, bringBack, answer)).then((content) => sendReport(core?.link, run.id, content));
}

const isEffort = (value: string | undefined): value is Effort => EFFORTS.includes(value as Effort);

/** What a role run submits: PSTACK_RESULT, set from its step's kind when the orchestrator spawns it. The rubber duck submits a duck result. */
function resultKindOfRun(env: NodeJS.ProcessEnv): ResultKind | undefined {
	if (isResultKind(env.PSTACK_RESULT)) return env.PSTACK_RESULT;
	return env.PSTACK_STAGE === DUCK_STAGE ? "duck" : undefined;
}

/** The /replan command's description: the spec and split steps of the workflow in the folder Pi loads pstack in. */
function replanDescription(home: string): string {
	let steps = DEFAULT_WORKFLOW.steps;
	try {
		steps = loadWorkflow(configDirs(mainCheckoutRoot(process.cwd()), home, PKG_DIR)).steps;
	} catch {
		// A bad workflow.json: epic start reports it; the description lists the default's steps.
	}
	const targets = replanTargets(steps);
	return `Send a plan awaiting approval back to a spec or split step: /replan ${targets.join(" | ") || "<step id>"}`;
}

/**
 * The orchestrator's view of the workflow. An active epic runs on the copy it started with, so its steps are shown;
 * otherwise the repository's workflow.json. A file that does not load is reported either way.
 */
function workflowSection(cwd: string, home: string, epicSteps: Steps | undefined): string {
	const dirs = configDirs(mainCheckoutRoot(cwd), home, PKG_DIR);
	let steps: Steps | undefined;
	let error: string | undefined;
	try {
		steps = loadWorkflow(dirs).steps;
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught);
	}
	if (epicSteps) {
		const lines = [workflowBrief(epicSteps), "", "These are the steps the active epic started with. Edits to workflow.json apply to the next epic."];
		if (error) {
			// A step rule the file breaks matters only to the next epic; a file that does not parse stops the active one too.
			let paused = false;
			try {
				loadWorkflow(dirs, { stepRules: false });
			} catch {
				paused = true;
			}
			lines.push(`workflow.json does not load: ${error}`, paused ? EPIC_PAUSED : "Fix workflow.json before starting another epic.");
		}
		return lines.join("\n");
	}
	if (steps) return workflowBrief(steps);
	return [`The workflow does not load: ${error}`, "Fix workflow.json before starting an epic."].join("\n");
}

/**
 * The round counter the dashboard shows at a story step: a review, check or proof shows the counter its failure charges;
 * a write or plan step shows its own when some step's failure charges it. Steps this epic lacks show none.
 */
function shownCounter(steps: Steps, id: string): string | undefined {
	const step = findStep(steps, id);
	if (!step) return undefined;
	if (FAILING_KINDS.has(step.kind)) return counterFor(steps, id);
	if (step.kind !== "write" && step.kind !== "plan") return undefined;
	const fails = (other: Step) => FAILING_KINDS.has(other.kind) || (other.kind === "write" && other.tested === true);
	return steps.story.some((other) => fails(other) && counterFor(steps, other.id) === id) ? id : undefined;
}

const prNumber = (url: string): string => {
	const match = /\/pull\/(\d+)/.exec(url);
	return match ? `#${match[1]}` : url;
};

/**
 * What the dashboard shows of the epic: `checkout-flow · wave 2/3`, per story `wave 2 · code review 2/3`, and the epic's
 * mode: a container epic's with the session's isolation status, a plain epic's on its own (the status alone with no epic).
 * `readOnly`: another Pi window drives the epic. `left`: the time left of the epic and of its stories, where known.
 */
export function epicView(board: Omit<Board, "roleRuns"> | undefined, orchestrator: boolean, auto = board?.auto ?? false, status = "", readOnly = false, left: { epic?: Range; stories: Record<string, Range | undefined> } = { stories: {} }): EpicView {
	if (!board) return { stories: [], auto, orchestrator, isolation: status };
	const { state, config, mergedPrs } = board;
	const stories = state.order.map((id) => state.stories[id]).filter(Boolean);
	const waves = Math.max(0, ...stories.map((s) => s.wave));
	const open = stories.filter((s) => !["done", "dropped", "blocked"].includes(s.stage));
	const wave = open.length > 0 ? Math.min(...open.map((s) => s.wave)) : waves;
	const line = `${state.slug.replace(/^\d{4}-\d{2}-\d{2}-/, "")} · ${state.phase === "running" && waves > 0 ? `wave ${wave}/${waves}` : state.phase.replace(/-/g, " ")}`;
	const waiting = waitingOnMerge(state, mergedPrs);
	// Nothing to wait for but a PR or a check is no time to show.
	const time = (range: Range | undefined, then?: string) => (range?.high ? leftText(range, then) : undefined);
	const asksUser = state.phase === "awaiting-approval" && !state.approved && !auto && !planPending(state);
	const epicTime = time(left.epic, asksUser ? "after approval" : "left");
	return {
		line: [line, epicTime].filter(Boolean).join(" · "),
		auto,
		orchestrator,
		...(readOnly ? { readOnly } : {}),
		// A plain epic's agents run on the host whatever the session has, so the session's status would mislead.
		isolation: (state.isolation ?? "plain") === "plain" ? "plain epic (agents on the host)" : ["container epic", status].filter(Boolean).join(" · "),
		stories: state.order.filter((id) => state.stories[id]).map((id) => {
			const s = state.stories[id];
			const stuck = s.stage === "stuck";
			const unmerged = waiting[id];
			if (unmerged) return { id, title: s.spec.title, detail: `waiting on merge ${unmerged.map((u) => (u.startsWith("story ") ? u : prNumber(u))).join(", ")}`, stuck };
			const loop = shownCounter(state.steps, stuck ? s.stuckAt?.stage ?? s.stage : s.stage);
			const stage = (stuck ? s.stuckAt?.stage : s.stage) ?? s.stage;
			const rounds = loop === undefined ? "" : ` ${Math.min(limitOf(state, s, loop), (s.rounds[loop] ?? 0) + (stuck ? 0 : 1))}/${limitOf(state, s, loop)}`;
			const label = stuck ? `stuck at ${stage.replace(/-/g, " ")}` : s.stage.replace(/-/g, " ");
			return { id, title: s.spec.title, detail: [`wave ${s.wave}`, `${label}${rounds}`, time(left.stories[id])].filter(Boolean).join(" · "), stuck };
		}),
	};
}

export interface PstackDeps extends OrchestratorDeps {
	manager: SubagentManager;
	/** The host sandbox: plain epics, a subagent's own tasks, and the main session until a container is chosen. A PlainSandbox when not given. */
	sandbox?: Sandbox;
	/** Picks the main session's sandbox at session start and on /isolation. */
	chooseSandbox?: typeof chooseSandbox;
}

export default function pstack(pi: ExtensionAPI, overrides: Partial<PstackDeps> = {}) {
	const depth = Number(process.env.PSTACK_DEPTH ?? 0);
	const subagentId = process.env.PSTACK_SUBAGENT_ID;
	const subagentLabel = process.env.PSTACK_SUBAGENT_LABEL;
	const stage = process.env.PSTACK_STAGE;
	const resultKind = resultKindOfRun(process.env);
	// A role-less task spawned in orchestrator mode: the orchestrator's limits apply here and to every task it spawns.
	const readonlyHelper = process.env.PSTACK_READONLY_HELPER === "1";
	// A helper whose agent file has its own tool list: that list is all it gets, whatever the mode or workflow.json says.
	const helperType = process.env.PSTACK_HELPER_TYPE;
	const agents = loadAgents();
	// What the user's git, ssh and gh config was at load: pstack's credentialed calls stop if an agent changes it.
	captureUserConfig();
	const deps: OrchestratorDeps = {
		home: os.homedir(),
		now: Date.now,
		runCommand,
		openPr,
		exec: runTool,
		createWorktree: async (cwd, label, id, base) => createWorktree(cwd, label, id, base),
		fetchPrState: ghPrState,
		...overrides,
	};
	// The host. A subagent's own tasks always run here: natively inside the container, or on the host in plain mode.
	const plain: Sandbox = overrides.sandbox ?? new PlainSandbox(deps);
	const choose = overrides.chooseSandbox ?? chooseSandbox;
	// The main session orchestrates, from a core shared by every session of this process in the repository
	// (core.ts): /new, /resume, /fork and /reload keep its runs and epic. Subagents never orchestrate and own their runs.
	let core: Core | undefined;
	let manager: SubagentManager | undefined = subagentId
		? (overrides.manager ??
			new SubagentManager(({ provider, model, usage, note }) => {
				pi.appendUsage({ kind: "subagent", provider, model, usage: usage as never, note });
			}, undefined, { limits: () => limitsFromEnv(process.env) }))
		: undefined;
	const runs = (): SubagentManager => {
		if (!manager) throw new Error("pstack: no session has started yet");
		return manager;
	};
	const requireCore = (): Core => {
		if (!core) throw new Error("pstack: no session has started yet");
		return core;
	};
	const orchestrator = (): Orchestrator => requireCore().orchestrator;
	let helperTools: Set<string> | undefined;
	let helperReason = HELPER_REASON;
	if (helperType !== undefined) {
		// A type that is no packaged agent with a list keeps only report_step, never a wider set.
		helperTools = new Set([...(agents.get(helperType)?.tools ?? []), "report_step"]);
		helperReason = `You are a ${helperType} helper: your only tools are ${[...helperTools].join(", ")}. Your final message is your report.`;
	} else if (readonlyHelper) {
		// A read-only role run (the rubber duck) keeps its submit_result.
		helperTools = new Set([...ORCHESTRATOR_TOOLS, "report_step", ...(resultKind ? ["submit_result"] : [])]);
	}
	let helperAllowTools: readonly string[] = [];
	const restrictHelper = (allowed: ReadonlySet<string>): void => {
		pi.setActiveTools(helperType === undefined ? restrictedTools(pi.getActiveTools(), allowed, helperAllowTools) : [...allowed]);
	};
	// A helper that reads pages: a page may try to have it read a secret here and put it in a web address.
	const readsWeb = helperType !== undefined && WEB_TOOLS.some((name) => helperTools?.has(name));
	if (readsWeb) cloneLinksAsFiles(process.env);
	const readPlaces = (cwd: string): ReadPlaces => {
		// In the container a linked worktree's .git names a host folder, so git can tell neither checkout there.
		const inSandbox = process.env.PSTACK_IN_SANDBOX === "1";
		return {
			cwd,
			checkout: checkoutRoot(cwd) ?? (inSandbox ? SESSION : undefined),
			main: mainCheckoutRoot(cwd) ?? (inSandbox ? "/src" : cwd),
			pkgDir: PKG_DIR,
			tmp: os.tmpdir(),
			home: deps.home,
			agentDirs: [path.join(deps.home, ".pi", "agent"), getAgentDir()],
		};
	};
	/** The environment that limits a helper's process: an agent with its own tool list always has one, another only when `restricted`. */
	const helperEnv = (agent: string, restricted: boolean): Record<string, string> | undefined => {
		if (agents.get(agent)?.tools) return { PSTACK_READONLY_HELPER: "1", PSTACK_HELPER_TYPE: agent };
		return restricted ? { PSTACK_READONLY_HELPER: "1" } : undefined;
	};
	let todos: TodoItem[] = [];
	let ui: ExtensionContext["ui"] | undefined;
	let layout: DashboardLayout = defaultLayout();
	let dashboard: ReturnType<typeof mountDashboard> | undefined;
	const makeTimings = (m: SubagentManager, link: Core["link"]): Timings => {
		const made = new Timings(path.join(deps.home, ".pi", "agent", "pstack", "timings.jsonl"), (line) => link.log?.(line));
		made.watch(m);
		return made;
	};
	const noHistory = new Timings(undefined);
	const timings = (): Timings => core?.timings ?? noHistory;
	const timeLeft = ({ state, config }: Omit<Board, "roleRuns">, runs: readonly SubagentRun[]) => {
		const now = Date.now();
		return {
			epic: epicLeft(state, config.maxParallelStories, runs, timings(), now),
			stories: Object.fromEntries(state.order.filter((id) => state.stories[id]).map((id) => [id, storyLeft(state, id, runs, timings(), now)])),
		};
	};
	const mount = (m: SubagentManager) => {
		const epic = (): EpicView | undefined => {
			if (!core) return undefined;
			// A core made by an older pstack (before a /reload) has no isolation status and no owner.
			const { orchestrator } = core;
			const board = orchestrator.snapshot();
			return epicView(board, orchestrator.mode, orchestrator.auto(), orchestrator.isolationStatus?.() ?? "", orchestrator.readOnly?.() ?? false, board && timeLeft(board, m.runs));
		};
		dashboard = mountDashboard((factory) => ui?.setWidget("pstack", factory), m, () => todos, () => layout, epic, (run) => runLeft(run, timings(), Date.now()));
	};
	if (manager) mount(manager);

	// The main session's own runs: the session's sandbox once its check answers, or why requireIsolation refuses them.
	// A core made by an older pstack (before a /reload) has neither method.
	const ownSandbox = (orchestrator: Orchestrator): Promise<Sandbox | string> => orchestrator.ownSandbox?.() ?? Promise.resolve(orchestrator.sessionSandbox?.() ?? plain);
	const makeDucks = (m: SubagentManager, link: PiLink, orchestrator: Orchestrator): Ducks =>
		new Ducks({ manager: m, link, report, pkgDir: PKG_DIR, home: deps.home, sandbox: () => ownSandbox(orchestrator), epic: () => orchestrator.snapshot?.()?.state.slug });

	/**
	 * Continues an own run a restart cut off, or with `followUp` one that finished, from its saved session under the same
	 * id, as the task tool started it: its agent, model and readonly flags, in the session's sandbox if it ran in that place.
	 * A container in-place run works on in its own tree from its recorded start (never startInPlace), once its recorded
	 * checkout is checked; a container worktree run brings its whole branch back. Its report arrives as a background run's
	 * does. A follow-up's message is its only prompt, and in orchestrator mode only a read-only helper takes one, as only
	 * one would start. Undefined on success.
	 */
	const continueOwn = async (made: Core, root: string, record: RunRecord, claim: () => boolean | string, followUp?: FollowUp): Promise<string | undefined> => {
		const why = (reason: string) => `Cannot ${followUp ? "follow up" : "continue"} ${record.id}: ${reason.replace(/\.$/, "")}.`;
		const sandbox = await ownSandbox(made.orchestrator);
		if (typeof sandbox === "string") return why(sandbox);
		if (followUp && made.orchestrator.mode && !record.readonlyHelper) {
			return why("it can edit files, and in orchestrator mode a task without role is a read-only helper; ask the user to type /orchestrator off");
		}
		const general = record.agent === "general";
		if (!general && !agents.has(record.agent)) return why(`no agent file defines ${record.agent}`);
		const place = await placeProblem(record, sandbox, root);
		if (place) return why(place);
		const keyless = sandbox.keyProblem?.(record.model);
		if (keyless) return why(keyless);
		const worktree = record.worktree && record.branch ? { branch: record.branch, dir: record.worktree } : undefined;
		let runCwd = record.cwd;
		let bringBack: (() => Promise<BroughtBack>) | undefined;
		if (record.sandboxRunId) {
			const { sandboxRunId, sandboxStart, checkout } = record;
			if (!sandboxStart || !checkout) return why("its start or checkout in the container is not recorded");
			const bad = await checkoutProblem(root, checkout, deps.exec);
			if (bad) return why(bad);
			try {
				({ runCwd, bringBack } = await inPlaceRun(sandbox, sandbox.mainRoot ?? root, record.cwd, record.id, { sandboxRunId, sandboxStart, checkout }));
			} catch (error) {
				return why(errorText(error));
			}
		} else if (worktree && sandbox.mode === "container") bringBack = await exportOnEnd(sandbox, sandbox.mainRoot ?? root, worktree, false);
		const taken = claim();
		if (taken !== true) return why(typeof taken === "string" ? taken : "another Pi window took it");
		let run: SubagentRun;
		try {
			run = made.manager.start(record.id, {
				label: followUp?.label ?? record.label,
				agent: record.agent,
				prompt: "",
				cwd: runCwd,
				model: record.model,
				thinking: record.thinking,
				readonly: record.readonly,
				env: helperEnv(record.agent, record.readonlyHelper),
				background: true,
				agentPrompt: general ? undefined : agents.get(record.agent)?.prompt,
				agentSource: general ? undefined : agentSource(record.id, record.agent, made.link),
				worktree,
				depth,
				sandbox,
				sessionFile: record.sessionFile,
				continueNote: followUp?.note ?? restartNote(record.endedAt ?? record.lastActivity, record.worktree ?? record.cwd),
				record: {
					kind: "own",
					origin: record.origin,
					...(record.sandboxRunId
						? { sandboxRunId: record.sandboxRunId, sandboxStart: sandbox.startOf?.(record.sandboxRunId) ?? record.sandboxStart, checkout: record.checkout }
						: {}),
				},
			});
		} catch (error) {
			return why(errorText(error));
		}
		reportWhenDone(made, run, bringBack, followUp !== undefined);
		return undefined;
	};

	/**
	 * Brings an own container run's work back from its record alone (its Pi has stopped, or the user dismisses it): an
	 * in-place run's changes to the checkout they apply to, once that recorded checkout is checked, or a worktree run's
	 * branch, once the record names the tree and branch pstack made for that run. Work that is not back stays in the volume.
	 */
	const bringBackOwn = async (made: Core, root: string, record: RunRecord): Promise<BroughtBack> => {
		const { sandboxRunId, sandboxStart, checkout, worktree, branch } = record;
		const stays = `Its work stays in the container's volume${sandboxRunId ? ` at /work/runs/${sandboxRunId}` : ""}, and pstack tries again when this conversation is next opened, or at /resume-agents.`;
		const notBack = (why: string) => ({ back: false, lines: [`Run ${record.id}'s work was not brought back: ${why.replace(/\.$/, "")}. ${stays}`] });
		try {
			const sandbox = await ownSandbox(made.orchestrator);
			if (typeof sandbox === "string") return notBack(sandbox);
			if (sandbox.mode !== "container") return notBack("this session runs agents on the host");
			const mainRoot = sandbox.mainRoot ?? root;
			let bringBack: () => Promise<BroughtBack>;
			if (sandboxRunId) {
				if (!sandboxStart || !checkout) return notBack("its start or checkout in the container is not recorded");
				const bad = await checkoutProblem(root, checkout, deps.exec);
				if (bad) return notBack(bad);
				({ bringBack } = await inPlaceRun(sandbox, mainRoot, record.cwd, record.id, { sandboxRunId, sandboxStart, checkout }));
			} else {
				const name = /^\/work\/trees\/([a-z0-9-]+)$/.exec(worktree ?? "")?.[1];
				if (!worktree || !branch || !name?.endsWith(`-${record.id}`) || branch !== `pstack/${name}` || !inContainer(record)) return notBack("its recorded worktree and branch are not the ones pstack makes for it");
				bringBack = await exportOnEnd(sandbox, mainRoot, { branch, dir: worktree }, false);
			}
			const { lines, back } = await bringBack();
			return { back, lines: back ? lines : [...lines, stays] };
		} catch (error) {
			return notBack(errorText(error));
		}
	};

	const newCore = (key: string, root: string | undefined): Core => {
		const link = new PiLink(root ? path.join(root, ".pi", "pstack", "pstack.log") : undefined);
		const m =
			overrides.manager ??
			new SubagentManager(
				({ provider, model, usage, note }) => {
					link.call("a usage record", (live) => live.appendUsage({ kind: "subagent", provider, model, usage: usage as never, note }));
				},
				undefined,
				// Every window on this checkout reserves run ids from one counter there.
				{ idRoot: root && savesRuns() ? root : undefined, limits: () => orchestrator.subagentLimits() },
			);
		const owner = processOwner();
		const orchestrator: Orchestrator = new Orchestrator(
			link,
			m,
			deps,
			PKG_DIR,
			(run) => report(run, key),
			plain,
			(mainRoot, config, generation, sessionRoot) =>
				choose({ home: deps.home, mainRoot, sessionRoot, pkgDir: PKG_DIR, config, deps, generation, log: (line) => link.log?.(line) }),
			{ owner },
		);
		const made: Core = { key, link, manager: m, orchestrator, ducks: makeDucks(m, link, orchestrator), stopWatch: () => {}, owner, stopOwner: () => {} };
		made.timings = makeTimings(m, link);
		// The main session's runs keep a record in the main checkout, so a restart can offer the ones it cut off.
		if (root && savesRuns()) {
			const knownAgents = () => new Set([...loadRoles(configDirs(root, deps.home, PKG_DIR)).keys(), ...agents.keys(), "general"]);
			m.useJournal(recordJournal(root, owner, knownAgents));
			const resume = new Resume({
				mainRoot: root,
				owner,
				knownAgents,
				plain,
				ownSandbox: () => ownSandbox(orchestrator),
				roles: orchestrator,
				continueOwn: (record, claim, followUp) => continueOwn(made, root, record, claim, followUp),
				bringBackOwn: (record) => bringBackOwn(made, root, record),
				report: (id, content) => sendReport(link, id, content),
				exec: deps.exec,
				log: (line) => link.log(line),
			});
			made.resume = resume;
			orchestrator.resumeHooks = {
				cutOffRoles: (slug) => resume.cutOffRoles(slug),
				dismissed: (ids) => {
					try {
						resume.markDismissed(ids);
					} catch (error) {
						link.log(`pstack could not mark runs ${ids.join(", ")} dismissed: ${errorText(error)}`);
					}
				},
				offerRoles: (ui) => {
					made.resuming = resume.offer(ui, "", { roles: true, own: false });
				},
			};
		}
		if (root) {
			// Other windows on this checkout see this process alive by its heartbeat; at each beat this one checks who drives the epic.
			try {
				const stopBeat = startHeartbeat(root, owner);
				const timer = setInterval(() => {
					try {
						orchestrator.checkOwner();
					} catch (error) {
						link.log(`pstack could not check who drives the epic: ${error instanceof Error ? error.message : String(error)}`);
					}
				}, HEARTBEAT_MS);
				timer.unref();
				made.stopOwner = () => {
					clearInterval(timer);
					stopBeat();
				};
			} catch (error) {
				link.log(`pstack could not write this window's heartbeat: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		// Subagents report their PR; only the main session asks GitHub how it stands.
		made.stopWatch = watchPrStates(m, deps.fetchPrState, 60_000, made.orchestrator.prWatch());
		cores().set(key, made);
		return made;
	};

	/**
	 * Marks the core's running subagents to restart at their next safe break, each continuing its own session, and says
	 * how many. A run the isolation policy refuses now is not marked; the policy is asked again at the break. A core made
	 * by an older pstack (kept across the /reload) that cannot refresh, or cannot ask the policy, refreshes nothing.
	 */
	const refreshRuns = (made: Core): void => {
		const { manager: m, orchestrator: o } = made;
		if (typeof m.refreshAll !== "function" || typeof o.relaunchProblem !== "function") return;
		const count = m.refreshAll(REFRESH_NOTE, (run, sandbox) => o.relaunchProblem(run, sandbox));
		if (count === 0) return;
		let restart = "";
		try {
			if (typeof o.imageOutdated === "function" && o.imageOutdated()) restart = " Extension and Pi changes apply after you restart Pi.";
		} catch (error) {
			made.link.log(`pstack could not compare the agent image with the running container's: ${errorText(error)}`);
		}
		ui?.notify(`Refreshing ${count} subagents at their next safe break.${restart}`, "info");
	};

	/**
	 * What herdr is told is blocked on the user, kept on the core so it survives a /reload; it emits through the core's live
	 * Pi, never the one it was made with. Only the main session in a TUI makes one: a subagent or a session in the sandbox
	 * has no pane for herdr to show. A core made by an older pstack has none, so one is made by shape.
	 */
	const herdrOf = (made: Core, hasUI: boolean): HerdrBlocked | undefined => {
		if (isHerdrBlocked(made.herdr)) return made.herdr;
		if (!hasUI || subagentId || process.env.PSTACK_IN_SANDBOX === "1") return undefined;
		made.herdr = new HerdrBlocked((event, data) => made.link.call("a herdr event", (live) => live.events.emit(event, data)));
		return made.herdr;
	};

	pi.on("ui_prompt_start", async (event) => {
		if (core && isHerdrBlocked(core.herdr)) core.herdr.prompt(true, (event as { title?: string }).title);
	});

	pi.on("ui_prompt_end", async () => {
		if (core && isHerdrBlocked(core.herdr)) core.herdr.prompt(false);
	});

	pi.on("session_start", async (event, ctx) => {
		ui = ctx.hasUI ? ctx.ui : undefined;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === "pstack-todo") todos = (entry.data as TodoItem[]) ?? [];
		}
		if (!subagentId) {
			const root = mainCheckoutRoot(ctx.cwd);
			// Before anything writes .pi/pstack/ (pstack.log first), keep it out of git status.
			if (root) ensureExcluded(root);
			const key = root ?? path.resolve(ctx.cwd);
			const found = cores().get(key);
			// A core made by an older pstack (before a /reload) has no rubber ducks or run times yet.
			if (found) {
				found.ducks ??= makeDucks(found.manager, found.link, found.orchestrator);
				found.timings ??= makeTimings(found.manager, found.link);
			}
			core = found ?? newCore(key, root);
			core.link.bind(pi);
			// Every new runtime loads herdr's extension again, with its count at zero, and herdr ignores our events until its own
			// session_start handler has run. Nothing is emitted until the handlers have all run (setImmediate: Pi awaits them one
			// after another), and then every hold is emitted once.
			const herdr = herdrOf(core, ctx.hasUI);
			const resumeHerdr = herdr?.pause();
			core.orchestrator.onWaiting = herdr ? (label) => herdr.waiting(label) : undefined;
			manager = core.manager;
			if (!dashboard) mount(manager);
			const live = core;
			live.orchestrator.onChange = () => dashboard?.refresh();
			dashboard?.refresh();
			const sessionId = ctx.sessionManager.getSessionId();
			live.session = { id: sessionId, ui };
			if (found) {
				found.orchestrator.adopt(ctx);
				// An in-process /resume opens an earlier conversation: its own cut-off runs are offered, by the startup offer if
				// that one has yet to ask. A /reload offers nothing, and restarts the running subagents at their next safe break,
				// so they read the files it reloaded.
				if (event.reason === "resume" && found.resume && !found.resume.startupWaiting) found.resuming = found.resume.offer(ui, sessionId, { roles: false, own: true });
				if (event.reason === "reload") refreshRuns(found);
			} else {
				const resume = live.resume;
				// A new run never takes a recorded id; the epic's running lists seed it too (sessionStart). An unreadable record
				// seeds nothing here; the offer below warns about it.
				if (resume) manager.seedIds(resume.ids());
				const dismissed = await live.orchestrator.sessionStart(ctx);
				live.orchestrator.resumeHooks?.dismissed(dismissed);
				// In the background, once the session's sandbox is chosen: Pi's startup does not wait on the user's answers.
				if (resume && event.reason !== "reload") live.resuming = resume.startup(() => live.session as NonNullable<Core["session"]>);
			}
			// A core made by an older pstack has no waiting(): it holds no label.
			herdr?.waiting(typeof live.orchestrator.waiting === "function" ? live.orchestrator.waiting() : undefined);
			if (resumeHerdr) setImmediate(resumeHerdr);
			dashboard?.refresh();
			return;
		}
		if (helperTools) {
			if (helperType === undefined) {
				try {
					helperAllowTools = loadWorkflow(configDirs(mainCheckoutRoot(ctx.cwd), deps.home, PKG_DIR)).orchestratorAllowTools;
					helperTools = new Set([...helperTools, ...helperAllowTools]);
				} catch {
					// A bad workflow.json keeps the read-only set.
				}
			}
			restrictHelper(helperTools);
		}
		dashboard?.refresh();
	});

	/**
	 * Where the main session's own tools run now: undefined for the host, a sandbox, or why they cannot run. A core made by
	 * an older pstack (before a /reload) has no toolSandbox, so with orchestrator mode on its tools are refused.
	 */
	const toolPlace = async (): Promise<Sandbox | string | undefined> => {
		const orchestrator = core?.orchestrator;
		if (!orchestrator?.mode) return undefined;
		if (typeof orchestrator.toolSandbox !== "function") return OLD_CORE_REASON;
		return orchestrator.toolSandbox();
	};

	// The reminders that calls drew, by call id, until their results come.
	const repeats = new RepeatCalls();
	const reminders = new Map<string, string>();
	pi.on("tool_call", async (event, ctx) => {
		// A call that another tool makes is that tool's doing, not the model's.
		const reminder = event.parentToolCallId ? undefined : repeats.note(event.toolName, event.input);
		const decision = await checkCall(event, ctx);
		if (reminder === undefined) return decision;
		// A refused call has no result to add to.
		if (decision?.block) return { ...decision, reason: `${decision.reason}\n\n${reminder}` };
		reminders.set(event.toolCallId, reminder);
		return decision;
	});
	pi.on("tool_result", (event) => {
		const reminder = reminders.get(event.toolCallId);
		if (reminder === undefined) return undefined;
		reminders.delete(event.toolCallId);
		// Pi drops the structured content when a handler replaces only the content.
		return { content: [...(event.content ?? []), { type: "text" as const, text: reminder }], ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
	});
	const checkCall = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		// Every pstack session, in any mode: the user merges PRs and deletes remote branches.
		if (isForbiddenTool(event.toolName)) return { block: true, reason: `${REMOTE_REASON} Refused the tool ${event.toolName}.` };
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const command = String(event.input.command ?? "");
			// Agents never push: the extension pushes story branches. Only the user's own session (orchestrator mode off) may.
			const cwd = ctx?.cwd ?? process.cwd();
			const userSession = !subagentId && core !== undefined && !core.orchestrator.mode;
			const push = userSession && /\bpush\b/.test(command) ? pushContextFor(cwd) : undefined;
			const forbidden = isForbiddenRemote(command, push);
			if (forbidden) return { block: true, reason: `${REMOTE_REASON} Refused: ${forbidden}.` };
			// The shared empty gh config folder must still be empty: an earlier command could have written a hosts.yml into it.
			emptyGhConfigDir(deps.home);
		}
		if (helperTools) {
			const command = event.toolName === "bash" ? String(event.input.command ?? "") : undefined;
			if (toolBlocked(event.toolName, command, helperTools)) return { block: true, reason: helperReason };
			const given = readsWeb ? localPaths(event.toolName, event.input) : [];
			if (given.length === 0) return undefined;
			const places = readPlaces(ctx?.cwd ?? process.cwd());
			const refused = given.map((each) => readRefusal(each, places)).find((reason) => reason !== undefined);
			return refused ? { block: true, reason: refused } : undefined;
		}
		const blocked = core?.orchestrator.toolCall(event);
		if (blocked) return blocked;
		// powershell refuses in its own execute, with the way to go instead.
		if (event.toolName !== "powershell" && REFUSED_WHEN_ISOLATED.has(event.toolName) && (await toolPlace()) !== undefined) {
			return { block: true, reason: `${event.toolName} is not available in an isolated session` };
		}
		return undefined;
	};

	if (!subagentId) {
		// The main session's shells run without GitHub credentials while it orchestrates. Subagents start without them.
		const spawnHook = (context: BashSpawnContext): BashSpawnContext =>
			core?.orchestrator.mode ? { ...context, env: withoutCredentials(context.env, emptyGhConfigDir(deps.home)) } : context;
		// In orchestrator mode the tools run where the epic's (or the session's) container is, asked at each call: undefined
		// is the host. A pause, or requireIsolation with no container, refuses the call; it never falls back to the host.
		const container = async (tool: string): Promise<ToolContainer | undefined> => {
			const where = await toolPlace();
			if (where === undefined) return undefined;
			if (typeof where === "string") throw new Error(where);
			const found = asToolContainer(where);
			if (found) return found;
			throw new Error(`${tool} cannot run in this session's sandbox (${where.status()})`);
		};
		const bash = createBashToolDefinition(process.cwd());
		pi.registerTool({
			...bash,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				const sandbox = await container("bash");
				const settings = pi.getSettings?.();
				// The host's shell settings and Pi's session variables are the host's: neither goes into the container.
				const live = sandbox
					? createBashToolDefinition(ctx.cwd, { operations: bashOperations(sandbox), exposeSessionEnvironment: false, spawnHook })
					: createBashToolDefinition(ctx.cwd, { shellPath: settings?.shellPath, commandPrefix: settings?.shellCommandPrefix, spawnHook });
				return live.execute(id, params, signal, onUpdate, ctx);
			},
		});
		const powershell = createPowerShellToolDefinition(process.cwd());
		pi.registerTool({
			...powershell,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				if (await container("powershell")) throw new Error(POWERSHELL_REASON);
				return createPowerShellToolDefinition(ctx.cwd, { spawnHook }).execute(id, params, signal, onUpdate, ctx);
			},
		});
		const read = createReadToolDefinition(process.cwd());
		pi.registerTool({
			...read,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				const sandbox = await container("read");
				// Refused before Pi resolves it, so Pi never asks the host whether a path outside the sandbox exists.
				if (sandbox) containerPath(sandbox, resolveToolPath(String(params.path ?? ""), ctx.cwd));
				const autoResizeImages = pi.getSettings?.()?.images?.autoResize ?? true;
				const live = createReadToolDefinition(ctx.cwd, { autoResizeImages, operations: sandbox ? readOperations(sandbox, signal) : undefined });
				return live.execute(id, params, signal, onUpdate, ctx);
			},
		});
		const grep = createGrepToolDefinition(process.cwd());
		pi.registerTool({
			...grep,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				const sandbox = await container("grep");
				if (sandbox) return containerGrep(sandbox)(id, params, signal, onUpdate, ctx);
				return createGrepToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			},
		});
		const find = createFindToolDefinition(process.cwd());
		pi.registerTool({
			...find,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				const sandbox = await container("find");
				return createFindToolDefinition(ctx.cwd, sandbox ? { operations: findOperations(sandbox, signal) } : undefined).execute(id, params, signal, onUpdate, ctx);
			},
		});
		const ls = createLsToolDefinition(process.cwd());
		pi.registerTool({
			...ls,
			defaultActive: false,
			execute: async (id, params, signal, onUpdate, ctx) => {
				const sandbox = await container("ls");
				return createLsToolDefinition(ctx.cwd, sandbox ? { operations: lsOperations(sandbox, { limit: params.limit, signal }) } : undefined).execute(id, params, signal, onUpdate, ctx);
			},
		});
	}

	pi.on("session_shutdown", async (event) => {
		// This runtime's Pi and UI are gone: nothing may use them again.
		dashboard?.dispose();
		dashboard = undefined;
		ui = undefined;
		if (core) {
			core.orchestrator.onChange = undefined;
			core.orchestrator.onWaiting = undefined;
			// A question box open across /new, /resume, /fork or quit is gone with its runtime; a reload keeps its count.
			if (event.reason !== "reload" && isHerdrBlocked(core.herdr)) core.herdr.clearPrompts();
			core.link.unbind(pi);
			core.orchestrator.detach();
			core = undefined;
			if (event.reason === "quit") {
				const all = [...cores().values()];
				cores().clear();
				for (const each of all) {
					// First: an offer under way would take the runs this cuts off for stale ones. An older pstack's core cannot say so.
					each.resume?.close?.();
					each.manager.stopAll("quit");
					each.stopWatch();
					// A core made by an older pstack (before a /reload) has no owner.
					each.stopOwner?.();
				}
				await Promise.all(all.map((each) => each.orchestrator.closeSandboxes?.()));
			}
		} else if (event.reason === "quit" || event.reason === "reload") manager?.stopAll(event.reason === "quit" ? "quit" : "stopped");
	});

	// After every extension's context handlers, where pi-tuck puts in a cut it has not saved yet. It can still cut in its own
	// context_with_system handler; that one request then carries the notes of the cut before.
	pi.on("context_with_system", (event, ctx) => {
		const messages = withNotesAfterCut(event.messages, ctx.sessionManager.getBranch(), pi.getActiveTools().includes("notes"));
		return messages && { messages };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		repeats.reset();
		reminders.clear();
		// A core made by an older pstack (before a /reload) has no restrictTools: it set the tools at session start.
		const orchestrating = core?.orchestrator.mode && typeof core.orchestrator.restrictTools === "function" ? core.orchestrator : undefined;
		if (helperTools || orchestrating) {
			// Again, since a session_start handler after ours may have changed them: on some models pi-web-access leaves only a
			// loader for its tools on. Pi puts an edit of selectedTools above what later handlers activate, but sees one only
			// when the list differs from the one it gave. Naming a tool twice always differs, and Pi drops the second.
			if (helperTools) restrictHelper(helperTools);
			else orchestrating?.restrictTools(pi);
			const tools = pi.getActiveTools();
			event.systemPromptOptions.selectedTools = [...tools, ...tools.slice(0, 1)];
		}
		const rules = modelRules();
		const project = checkoutRoot(ctx.cwd) ?? ctx.cwd;
		const has = (...parts: string[]) => fs.existsSync(path.join(project, ...parts));
		const lines = [
			`pstack is installed at ${PKG_DIR}. Its skills use Cursor tool names. Before you follow any pstack skill, read ${ADAPTER} once per session. It maps those names to Pi.`,
			`The poteto-mode skill is ${path.join(PKG_DIR, "skills", "poteto-mode", "SKILL.md")}.`,
			// Pi's prompt has no date, and a model asked for one makes it up. UTC, as in a saved report's file name.
			`Today's date is ${new Date(deps.now()).toISOString().slice(0, 10)} (UTC). Your training data is older, so never guess the date.`,
		];
		if (rules) lines.push(`pstack model roles, from ${rules.file}:`, rules.text);
		else lines.push("No pstack model rule exists yet. Each role uses its skill's default until /skill:setup-pstack writes ~/.pi/agent/pstack-models.md.");
		const glossary = ["GLOSSARY-MAP.md", "GLOSSARY.md"].find((name) => has(name));
		if (glossary) lines.push(`${glossary} at the project's root fixes what its terms mean. Read it before you plan, write or review code here, and use its words.`);
		if (has("docs", "adr")) lines.push("docs/adr records decisions of this project and why they were made. Read the ones that touch your change before you go against them.");
		if (subagentId) {
			lines.push(
				"",
				`You are pstack subagent "${subagentLabel}" (${subagentId}). The agent that delegated this task watches a dashboard of your progress.`,
				'Call report_step when you start each step of the playbook or plan you follow. Give the step a short name, its number and the total, and the playbook when there is one, such as step "Plan the fix", index 3, total 6, playbook "bug-fix".',
				"In each report_step, give turns_left_min and turns_left_max: your range for how many more of your own turns the whole task needs, up to your final report, not only this step. A turn is one reply of yours with its tool calls. Keep the range wide while much is unknown. When you learn something that changes it a lot, call report_step again with the new range, and say why in estimate_note. Call it together with your next tool call, so it takes no turn of its own.",
				`${helperType === undefined ? "When you open a pull request, call report_step with pr_url. " : ""}Your final message is your report to that agent.`,
			);
		}
		if (resultKind) {
			const story = process.env.PSTACK_STORY ? `, story ${process.env.PSTACK_STORY}` : "";
			lines.push(
				`You run the ${stage ?? resultKind} step as role ${process.env.PSTACK_ROLE ?? "unknown"}${story}. End by calling submit_result once with your result. The extension reads only submit_result: a run without it counts as no result.`,
			);
		}
		if (helperTools) lines.push("", helperReason);
		if (core) lines.push(...core.orchestrator.promptLines());
		if (core?.orchestrator.mode) {
			const epic = core.orchestrator.snapshot()?.state;
			lines.push("", workflowSection(ctx.cwd, deps.home, epic && epic.phase !== "done" ? epic.steps : undefined));
		}
		event.systemPromptOptions.sections.pstack = lines.join("\n");
	});

	if (depth < MAX_DEPTH) {
		/** The finished runs of this conversation that `notesFrom` names, or the first reason one cannot be used. */
		const notesOf = (ids: readonly string[] | undefined, ctx: ExtensionContext): SubagentRun[] | string => {
			const notes: SubagentRun[] = [];
			for (const id of new Set(ids)) {
				const found = finishedReport(runs().runs, id, core ? ctx.sessionManager.getSessionId() : undefined);
				if (typeof found === "string") return found;
				notes.push(found);
			}
			return notes;
		};

		/**
		 * A follow-up message to a finished subagent this conversation started: only from the main session, and only with
		 * description, prompt and notesFrom, since the run keeps its own agent, model and folder.
		 */
		const followUp = async (params: { followUp?: string; description: string; prompt: string; notesFrom?: string[] } & Record<string, unknown>, ctx: ExtensionContext): Promise<string> => {
			const id = params.followUp ?? "";
			const why = (reason: string) => `Cannot follow up ${id}: ${reason}.`;
			if (subagentId || process.env.PSTACK_IN_SANDBOX === "1") return why("follow-ups are only for the main session");
			if (FOLLOW_UP_UNSET.some((key) => params[key] !== undefined)) return why("a follow-up keeps the run's agent, model and folder; give only followUp, description, prompt and notesFrom");
			const resume = core?.resume;
			if (!resume) return why(`no run ${id}`);
			const notes = notesOf(params.notesFrom, ctx);
			if (typeof notes === "string") return notes;
			const sent = await resume.followUp(id, ctx.sessionManager.getSessionId(), withNotes(params.prompt, notes), params.description);
			if ("refused" in sent) return sent.refused;
			return `Sent the follow-up to subagent ${id} "${sent.label}". Its answer arrives as a message when it finishes.`;
		};

		pi.registerTool({
			name: "task",
			label: "Task",
			description:
				"Delegate work to a pstack subagent: a separate Pi process with its own context window. Runs in the background by default and posts its report as a message when it finishes. The user sees every subagent's current step on the pstack dashboard. With role, it runs a step of the active epic on the role file's model: the step that role is an agent of, in the workflow the orchestrator is given.",
			promptSnippet: "Delegate work to a background pstack subagent (pstack's Cursor `Task`), or run a step of the active epic with role.",
			promptGuidelines: [
				"Use the task tool wherever a pstack skill says `Task`. Map its fields with the pstack Pi adapter.",
				"After starting a background task, do not poll it with task_control. Its report arrives as a message when it finishes.",
				"Give the task tool role (and story for story steps) to run a step of the active epic; never pass model, readonly or subagent_type with role.",
				"To ask a finished subagent of this conversation something more, call task with followUp set to its id and the message as prompt; it keeps its own conversation, agent and model. A running subagent cannot take one.",
				'Before every ask_user call, spawn task with role "rubber-duck" (no story) on the decision; pstack runs it on a model from the other family.',
			],
			parameters: Type.Object({
				role: Type.Optional(
					Type.String({
						description: 'An agent of a step of the active epic, such as code-writer. Runs the step the story (or the epic) is at with the role\'s model and instructions. "rubber-duck" runs the second opinion ask_user needs.',
					}),
				),
				story: Type.Optional(Type.String({ description: "Story id, for story steps with role" })),
				description: Type.String({ description: "Short label shown on the dashboard, 3 to 5 words. With followUp it may be empty, to keep the run's earlier label." }),
				prompt: Type.String({ description: "The full brief. List file paths, and paste upstream reports or, without role, name finished subagents of this conversation in notesFrom; the subagent sees nothing else. With followUp, the message to the subagent." }),
				notesFrom: Type.Optional(
					Type.Array(Type.String(), {
						description: 'Ids of finished subagents of this conversation, such as ["a1","a2"]. Their full reports are added to the end of prompt, so do not paste them.',
					}),
				),
				followUp: Type.Optional(
					Type.String({
						description:
							"The id of a finished subagent this conversation started (such as a3): it continues its own conversation under that id with prompt as its only new message, and its answer arrives as a message. Give only description, prompt and notesFrom with it.",
					}),
				),
				subagent_type: Type.Optional(
					Type.String({ description: 'Agent persona: "generalPurpose" (default), "poteto-agent" or "comment-sicko"; for the deep-research skill, "researcher" (one topic of web research) or "report-writer" (the report from the researchers\' notes)' }),
				),
				model: Type.Optional(
					Type.String({
						description: 'Cursor slug (claude-opus-5-5-xhigh), role value ("opus high"), Pi pattern (opus:high), or inherit-parent',
					}),
				),
				readonly: Type.Optional(Type.Boolean({ description: "Remove the edit and write tools. The brief should still say not to edit files." })),
				worktree: Type.Optional(Type.Boolean({ description: "Run in a new git worktree on its own branch (pstack's environment: cloud)" })),
				base_branch: Type.Optional(Type.String({ description: "Branch or commit the worktree starts from (default HEAD)" })),
				cwd: Type.Optional(Type.String({ description: "Working directory (default: this session's)" })),
				run_in_background: Type.Optional(Type.Boolean({ description: "Default true. false waits for the report." })),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				if (params.followUp !== undefined) return text(await followUp(params, ctx));
				if (params.role !== undefined) {
					if (params.notesFrom?.length) return text("notesFrom goes with a task without role; paste upstream reports into a role's brief.");
					if (subagentId) return text("A task with role runs only from the main session, which orchestrates the epic.");
					if (params.role === DUCK_ROLE) return text(await requireCore().ducks.spawn(params, signal, ctx));
					return text(await orchestrator().roleTask({ ...params, role: params.role }, signal, ctx));
				}
				if (params.story !== undefined) return text("story goes with role. Give the role of the step to run.");
				// A role run, and every helper below it, runs helpers on the role's own model.
				const forcedModel = process.env.PSTACK_FORCE_MODEL;
				const roleRun = resultKind !== undefined;
				if ((roleRun || forcedModel !== undefined) && (params.model !== undefined || params.worktree)) return text(ROLE_HELPER_REASON);
				const type = (params.subagent_type ?? "generalPurpose").replace(/^pstack:/, "");
				const general = ["generalPurpose", "general-purpose", "general"].includes(type);
				const ownTools = general ? undefined : agents.get(type)?.tools;
				if (ownTools) {
					if (params.worktree) return text(`A ${type} only reads, so it takes no worktree.`);
					const here = new Set(pi.getAllTools().map((tool) => tool.name));
					const missing = WEB_TOOLS.filter((name) => ownTools.includes(name) && !here.has(name));
					if (missing.length > 0) {
						return text(
							`The ${type} subagent needs the web tools ${missing.join(", ")}, from ${WEB_PACKAGE}. Ask the user to run "pi install ${WEB_PACKAGE}" and restart Pi; never install it yourself. The README's "Deep research" section says how to keep search on Exa.`,
						);
					}
				}
				// In orchestrator mode, in its helpers and in role runs, a task without role is a read-only helper. An agent with its own tool list always is.
				const restricted = readonlyHelper || roleRun || core?.orchestrator.mode === true || ownTools !== undefined;
				if (restricted && params.worktree) {
					return text("A task without role is a read-only helper here, so it takes no worktree. Run the step with role, or ask the user to type /orchestrator off.");
				}
				const manager = runs();
				if (!general && !agents.has(type)) {
					return text(`Unknown subagent_type "${type}". Use generalPurpose or one of: ${[...agents.keys()].join(", ")}.`);
				}
				// Before the sandbox, a run id or a worktree: a refusal leaves nothing behind.
				const notes = notesOf(params.notesFrom, ctx);
				if (typeof notes === "string") return text(notes);
				// The main session's runs go where the session's agents run; a subagent's run where the subagent runs.
				const sandbox = core ? await ownSandbox(core.orchestrator) : plain;
				if (typeof sandbox === "string") return text(sandbox);

				const forcedThinking = process.env.PSTACK_FORCE_THINKING;
				const choice: ReturnType<typeof resolveModel> = forcedModel
					? { model: forcedModel, thinking: isEffort(forcedThinking) ? forcedThinking : undefined }
					: resolveModel(forcedModel === undefined ? params.model : undefined, ctx);
				// A container passes in only an API key: an OAuth-only provider is refused, never run on the host instead.
				const keyless = sandbox.keyProblem?.(choice.model);
				if (keyless) return text(keyless);

				const id = manager.reserveId();
				const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
				// The main session's runs save their sessions in its main checkout; a subagent's helpers keep none.
				const sessionRoot = core && savesRuns() ? (sandbox.mainRoot ?? mainCheckoutRoot(ctx.cwd)) : undefined;
				let sessionFile: string | undefined;
				try {
					sessionFile = sessionRoot ? sandbox.sessionFile(sessionRoot, id) : undefined;
				} catch (error) {
					return text(isSandboxPaused(error) ? error.message : `Could not place the run's session: ${errorText(error)}`);
				}
				let worktree: { branch: string; dir: string } | undefined;
				// Where the run works, and in a container what brings its work to the host when it ends: report lines.
				let runCwd = cwd;
				let bringBack: (() => Promise<BroughtBack>) | undefined;
				let sandboxRunId: string | undefined;
				if (params.worktree) {
					try {
						worktree = await sandbox.createWorktree(cwd, params.description, id, params.base_branch);
					} catch (error) {
						return text(`Could not create a worktree in ${cwd}: ${(error as Error).message}`);
					}
					// Into the checkout the container mounts, never one a model-chosen cwd names.
					if (sandbox.mode === "container") bringBack = await exportOnEnd(sandbox, sandbox.mainRoot ?? mainCheckoutRoot(cwd) ?? cwd, worktree);
				} else if (sandbox.mode === "container") {
					try {
						// A read-only helper reads the checkout through /src and writes nothing back.
						if (restricted || params.readonly) runCwd = sandbox.toSandboxPath(cwd);
						else {
							if (!sandbox.startInPlace || !sandbox.finishInPlace) return text(OLD_SANDBOX_REASON);
							// The container's own main checkout; the run's changes go back to the checkout its cwd is in.
							({ runCwd, sandboxRunId, bringBack } = await inPlaceRun(sandbox, sandbox.mainRoot ?? mainCheckoutRoot(cwd) ?? cwd, cwd, id));
						}
					} catch (error) {
						return text(`Could not start the task in the container: ${errorText(error)}`);
					}
				}

				const background = (params.run_in_background ?? true) && ctx.hasUI && depth === 0;
				const run = manager.start(id, {
					label: params.description,
					agent: general ? "general" : type,
					prompt: withNotes(params.prompt, notes),
					cwd: runCwd,
					model: choice.model,
					thinking: choice.thinking,
					modelNote: choice.note,
					readonly: restricted || (params.readonly ?? false),
					env: helperEnv(type, restricted),
					background,
					agentPrompt: general ? undefined : agents.get(type)?.prompt,
					agentSource: general ? undefined : agentSource(id, type, core?.link),
					worktree,
					depth,
					sandbox,
					sessionFile,
					record: core
						? {
								kind: "own",
								origin: ctx.sessionManager.getSessionId(),
								...(sandboxRunId ? { sandboxRunId, sandboxStart: sandbox.startOf?.(sandboxRunId), checkout: sandbox.checkoutOf?.(sandboxRunId) } : {}),
							}
						: undefined,
				});

				if (background) {
					// Background runs exist only in the main session: the report goes to whichever session is live then.
					reportWhenDone(core, run, bringBack);
					const where = worktree
						? ` in worktree ${worktree.dir} on branch ${worktree.branch}`
						: bringBack
							? " in a copy of the checkout in the container; its edits come back to the checkout as a patch when it ends"
							: "";
					const note = choice.note ? ` ${choice.note}` : "";
					return text(
						`Started subagent ${id} "${params.description}" on ${shortModel(choice.model, choice.thinking) || "the default model"}${where}.${note} Its report arrives as a message when it finishes.`,
					);
				}

				const onAbort = () => manager.stop(id);
				signal?.addEventListener("abort", onAbort, { once: true });
				// The session may be gone by the time the run ends, and `core` with it.
				const startedIn = core;
				const finished = await run.done;
				signal?.removeEventListener("abort", onAbort);
				return text(await reportWith(startedIn, finished, bringBack));
			},
		});

		pi.registerTool({
			name: "task_control",
			label: "Task control",
			description: "List pstack subagents, stop one, or clear finished ones from the dashboard.",
			parameters: Type.Object({
				action: StringEnum(["list", "stop", "clear"] as const),
				id: Type.Optional(Type.String({ description: "Subagent id (a1, a2, ...) or label, for stop" })),
			}),
			async execute(_toolCallId, params) {
				const manager = runs();
				if (params.action === "clear") {
					manager.clearFinished();
					return text("Cleared finished subagents.");
				}
				if (params.action === "stop") {
					const run = params.id ? manager.get(params.id) : undefined;
					if (!run) return text(`No subagent "${params.id}".`);
					return text(manager.stop(run.id) ? `Stopping ${run.id} "${run.label}".` : `${run.id} is not running.`);
				}
				if (manager.runs.length === 0) return text("No subagents.");
				return text(
					manager.runs
						.map((run) => {
							const step = run.step ? ` step ${run.step.index ?? "?"}/${run.step.total ?? "?"} ${run.step.text}` : "";
							return `${run.id} "${run.label}" ${run.status}${step}${run.prUrl ? ` PR ${run.prUrl}` : ""}`;
						})
						.join("\n"),
				);
			},
		});
	}

	if (!subagentId) {
		pi.registerTool({
			name: "ask_user",
			label: "Ask user",
			description:
				"Ask the user one or more questions, each with optional choices and your recommendation (pstack's Cursor `AskQuestion`). Needs duck_run: a finished rubber duck run that started after your previous ask_user. The user sees each recommendation and the duck's second opinion.",
			promptSnippet: "Ask the user questions with optional choices and your recommendation, after a rubber duck run (pstack's Cursor `AskQuestion`).",
			// Parallel asks would race for one duck run: Pi runs a message's tool calls one by one when this tool is among them.
			executionMode: "sequential",
			promptGuidelines: [
				'Ask the user only through ask_user. First spawn task with role "rubber-duck" on the decision, options, your recommendation and the facts; then pass its id as duck_run.',
			],
			parameters: Type.Object({
				questions: Type.Array(
					Type.Object({
						question: Type.String(),
						recommendation: Type.String({ description: "The answer you recommend, and why, in one line" }),
						options: Type.Optional(Type.Array(Type.String())),
						allow_multiple: Type.Optional(Type.Boolean()),
					}),
				),
				duck_run: Type.String({ description: 'Id of the finished rubber duck run (task role "rubber-duck") on this decision, such as a4' }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const shared = requireCore();
				// Only the plan question (options exactly Approve, Change, Re-plan) approves: picking Approve is the user's own approval, like /approve.
				// Only the curator question (options exactly Apply, Skip) applies a held curator edit.
				type Question = Parameters<typeof isPlanQuestion>[0];
				const curatorRole = (question: Question) => curatorQuestionRole(question);
				const hooks = {
					note: (question: Question) => {
						if (isPlanQuestion(question)) return shared.orchestrator.planLine();
						const role = curatorRole(question);
						return role ? shared.orchestrator.curatorNote(role) : undefined;
					},
					onAnswer: (question: Question, answer: string) => {
						if (answer === "Approve" && isPlanQuestion(question)) return shared.orchestrator.approvedByUser();
						const role = curatorRole(question);
						return answer === "Apply" && role ? shared.orchestrator.applyCuratorEdit(role) : [];
					},
				};
				return text(await shared.ducks.ask(params, ctx.hasUI ? ctx.ui : undefined, ctx.model?.provider, hooks));
			},
		});
	}

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Replace the todo list for this task. It is shown to the user under the pstack dashboard. Send the whole list each time with one item in_progress.",
		promptSnippet: "Keep the task's todo list (pstack's 'open a todolist').",
		parameters: Type.Object({
			items: Type.Array(
				Type.Object({
					content: Type.String(),
					status: StringEnum(["pending", "in_progress", "completed"] as const),
				}),
			),
		}),
		async execute(_toolCallId, params) {
			todos = params.items;
			pi.appendEntry("pstack-todo", todos);
			dashboard?.refresh();
			const done = todos.filter((item) => item.status === "completed").length;
			const current = todos.find((item) => item.status === "in_progress");
			return text(`Plan: ${done}/${todos.length} done.${current ? ` In progress: ${current.content}.` : ""}`);
		},
	});

	pi.registerTool({
		name: "notes",
		label: "Notes",
		description:
			"Add to your working notes for this session: the goal, decisions with their reason, and open questions. They stay whole when the old conversation is cut to a summary. Each call adds to the earlier notes; goal replaces the goal, and drop removes notes by id, such as a question that got its answer. With no arguments it returns the notes.",
		promptSnippet: "Keep working notes that stay when the old conversation is cut.",
		promptGuidelines: [
			"Call notes when the goal is clear or changes, when the user settles something, when you choose between real alternatives, and when a question stays open. One short line each. The old conversation can be cut at any time, and the reasons behind choices are what a summary loses. Steps and progress go in todo, not in notes.",
		],
		parameters: Type.Object({
			goal: Type.Optional(Type.String({ description: "What the user wants in the end, in one line" })),
			decisions: Type.Optional(Type.Array(Type.Object({ what: Type.String(), why: Type.String({ description: "The reason, and what was turned down" }) }))),
			questions: Type.Optional(Type.Array(Type.String(), { description: "Questions still open" })),
			drop: Type.Optional(Type.Array(Type.String(), { description: "Ids of notes that no longer hold, such as d2 or q3" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const before = notesOf(ctx.sessionManager.getBranch());
			const made = changeNotes(before, params);
			if ("refused" in made) return text(made.refused);
			if (notesText(made.notes) !== notesText(before)) pi.appendEntry(NOTES_ENTRY, made.notes);
			return text(made.said);
		},
	});

	if (!subagentId) {
		pi.registerCommand("notes", {
			description: "Show the agent's working notes: the goal, decisions and open questions it keeps when the old conversation is cut",
			handler: async (_args, ctx) => {
				ctx.ui.notify(notesText(notesOf(ctx.sessionManager.getBranch())) || "No working notes yet. Ask the agent to note something, or let it do so as you work.", "info");
			},
		});

		// The orchestrator cannot write files: this is how it saves a report. It runs in Pi's own process on the host, like todo and epic.
		pi.registerTool({
			name: "save_report",
			label: "Save report",
			description: "Save the finished report of a report-writer subagent as a file under .pi/pstack/research in the project. Pass the writer's run id and a title; the file is named from the date and the title and never replaces another.",
			promptSnippet: "Save a report-writer's finished report as a file in the project (deep research).",
			parameters: Type.Object({
				run: Type.String({ description: "Id of the finished report-writer run, such as a4" }),
				title: Type.String({ description: "The report's title; it names the file" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const found = finishedReport(runs().runs, params.run, ctx.sessionManager.getSessionId());
				if (typeof found === "string") return text(found);
				if (found.agent !== "report-writer") {
					return text(
						`save_report saves only a report-writer's report; ${found.id} is a ${found.agent}. Nothing is saved yet. Now call task with subagent_type "report-writer", the question in prompt, and notesFrom naming every finished researcher, such as ["${found.id}"]. Then call save_report with the writer's id.`,
					);
				}
				const root = mainCheckoutRoot(ctx.cwd) ?? path.resolve(ctx.cwd);
				try {
					const file = saveReport(root, params.title, found.output, deps.now());
					return text(`Saved the report to ${file}.`);
				} catch (error) {
					return text(errorText(error));
				}
			},
		});
	}

	if (resultKind) {
		pi.registerTool({
			name: "submit_result",
			label: "Submit result",
			description: `Submit your ${stage ?? resultKind} result to the pstack extension. Call it once, when your work is done. The extension reads only this result.`,
			promptSnippet: `Submit the ${stage ?? resultKind} step's result to the pstack extension.`,
			promptGuidelines: ["Call submit_result once at the end of the step, with the fields your role instructions name."],
			parameters: schemaForResult(resultKind),
			async execute() {
				return text("Recorded.");
			},
		});
	}

	if (!subagentId) {
		pi.registerTool({
			name: "epic",
			label: "Epic",
			description:
				"The orchestrator's epic: start one (name and size tiny, small or epic), show its status (slug, steps, rounds, PRs, what can start next), or flag a story risky so it gets the workflow's risky-only steps. One epic per repository at a time.",
			promptSnippet: "Start an epic, show its status, or flag a story risky (orchestrator only).",
			promptGuidelines: ["Run the epic tool with action status after a restart, and before spawning when unsure what comes next."],
			parameters: Type.Object({
				// Type.Enum with type string is the JSON StringEnum builds, and it keeps the TypeScript types.
				action: Type.Enum(["start", "status", "flag_risky"], { type: "string" }),
				name: Type.Optional(Type.String({ description: "start: the epic's name" })),
				size: Type.Optional(Type.Enum(["tiny", "small", "epic"], { type: "string" })),
				story: Type.Optional(Type.String({ description: "flag_risky: the story id" })),
				risky: Type.Optional(Type.Boolean({ description: "flag_risky: true to flag, false to clear" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				return text(await orchestrator().epicTool(params, ctx));
			},
		});

		pi.registerCommand("approve", {
			description: "Approve the epic's plan so its stories can start",
			handler: async (_args, ctx) => orchestrator().approveCommand(ctx),
		});
		pi.registerCommand("auto", {
			description: "pstack auto mode on|off: skip plan approval and the curator's confirmation (never merges, loop limits still stop)",
			handler: async (args, ctx) => orchestrator().autoCommand(args, ctx),
		});
		pi.registerCommand("orchestrator", {
			description: "Orchestrator mode on|off: on keeps only read-only tools, bash that does not write, and pstack's own tools in this session",
			handler: async (args, ctx) => orchestrator().orchestratorCommand(args, ctx),
		});
		pi.registerCommand("story", {
			description: "Resolve a story: /story <id> pass | retry [n] | drop (id spec for a stuck spec loop)",
			handler: async (args, ctx) => orchestrator().storyCommand(args, ctx),
		});
		pi.registerCommand("isolation", {
			description: "Check the container engine again and show how agents are isolated: the status, the engine and what named it",
			handler: async (_args, ctx) => orchestrator().isolationCommand(ctx),
		});
		pi.registerCommand("refresh", {
			description: "Reload skills, agent files and project context, as /reload does; running subagents restart at their next safe break with them",
			handler: async (_args, ctx) => ctx.reload(),
		});
		pi.registerCommand("resume-agents", {
			description: "Offer the subagents a restart cut off again: continue, dismiss or keep each for later",
			handler: async (_args, ctx) => {
				const live = requireCore();
				if (!live.resume) {
					ctx.ui.notify("pstack keeps a run record only in a git repository's main session, so there is nothing to resume here.", "info");
					return;
				}
				const offer = live.resume.offer(ctx.ui, ctx.sessionManager.getSessionId(), { roles: true, own: true });
				live.resuming = offer;
				if ((await offer) === 0) ctx.ui.notify("pstack: no cut-off subagents to offer.", "info");
			},
		});
		const historyText = (): string => {
			const entries = listHistory(deps.home);
			return entries.length === 0 ? "No curator edits yet." : entries.map(historyLine).join("\n");
		};
		pi.registerCommand("curator-history", {
			description: "List the curator's edits to your role files, newest first: id, time, role, epic and why",
			handler: async (_args, ctx) => ctx.ui.notify(historyText(), "info"),
		});
		pi.registerCommand("curator-undo", {
			description: "Undo a curator edit to a role file: /curator-undo <id> (see /curator-history). The undo is recorded too, so it can be undone",
			handler: async (args, ctx) => {
				const id = args.trim();
				if (!id) {
					const recent = listHistory(deps.home).slice(0, 10);
					ctx.ui.notify(recent.length === 0 ? "No curator edits yet." : `Pick one: /curator-undo <id>\n${recent.map(historyLine).join("\n")}`, "info");
					return;
				}
				const confirm = ctx.hasUI
					? async (diff: string) => {
							await ctx.ui.editor("The file changed since that edit (- now, + restored). Close to answer.", diff);
							return ctx.ui.confirm(`Undo ${id}?`, "It replaces the file with the version from before that edit.");
						}
					: () => undefined;
				const line = await undoEdit(deps.home, id, confirm, new Date(deps.now()));
				ctx.ui.notify(line, /^(Undid)/.test(line) ? "info" : "warning");
			},
		});
		pi.registerCommand("replan", {
			description: replanDescription(deps.home),
			handler: async (args, ctx) => orchestrator().replanCommand(args, ctx),
		});
	}

	if (subagentId) {
		pi.registerTool({
			name: "report_step",
			label: "Report step",
			description: "Tell the delegating agent's dashboard which step you are on, how many turns the whole task still needs, and the PR URL once you open one.",
			promptSnippet: "Report your current playbook step or PR URL to the delegating agent's dashboard.",
			parameters: Type.Object({
				step: Type.String({ description: 'Short step name, such as "Reproduce" or "Plan the fix"' }),
				index: Type.Optional(Type.Number({ description: "1-based step number" })),
				total: Type.Optional(Type.Number({ description: "Number of steps" })),
				playbook: Type.Optional(Type.String({ description: 'Playbook name, such as "bug-fix"' })),
				turns_left_min: Type.Optional(Type.Number({ description: "Fewest turns the whole task still needs, up to your final report" })),
				turns_left_max: Type.Optional(Type.Number({ description: "Most turns the whole task still needs" })),
				estimate_note: Type.Optional(Type.String({ description: 'Why the range changed a lot, in a few words, such as "cause is in two modules"' })),
				pr_url: Type.Optional(Type.String()),
			}),
			async execute() {
				return text("Recorded.");
			},
		});
	}

	const LAYOUT_NOTES: Record<DashboardLayout, string> = {
		tabs: `Chat / Agents tabs on the top line (${AGENTS_KEY} or /agents switches)`,
		side: "side panel, top right (needs 110+ columns)",
		above: "above the input",
	};

	pi.registerCommand("dashboard", {
		description: "Choose the pstack dashboard layout: tabs, side or above. No argument cycles through them.",
		handler: async (args, ctx) => {
			const wanted = args.trim().toLowerCase();
			const pick = DASHBOARD_LAYOUTS.find((option) => option === wanted);
			if (wanted && !pick) {
				ctx.ui.notify(`Unknown layout "${wanted}". Use /dashboard tabs, side or above.`, "warning");
				return;
			}
			layout = pick ?? DASHBOARD_LAYOUTS[(DASHBOARD_LAYOUTS.indexOf(layout) + 1) % DASHBOARD_LAYOUTS.length];
			dashboard?.refresh();
			ctx.ui.notify(`pstack dashboard: ${LAYOUT_NOTES[layout]}.`, "info");
		},
	});

	const showAgents = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI || !dashboard) return;
		const result = await dashboard.openAgents(ctx.ui);
		if (result) await ctx.ui.editor(`${result.report.id} ${result.report.label}`, wholeReport(result.report));
	};

	pi.registerCommand("agents", {
		description: `Open the pstack Agents tab (also ${AGENTS_KEY}): every subagent's step and report; stop one or clear finished ones`,
		handler: async (_args, ctx) => showAgents(ctx),
	});

	pi.registerShortcut(AGENTS_KEY, {
		description: "Switch to the pstack Agents tab",
		handler: (ctx) => {
			void showAgents(ctx);
		},
	});
}
