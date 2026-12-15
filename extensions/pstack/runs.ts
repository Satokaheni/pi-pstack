import { readFileSync } from "node:fs";
import path from "node:path";
import { type Owner, withLock, withRetry, writeJsonAtomic } from "./owners.ts";

export type RecordState = "running" | "finished" | "cut-off" | "dismissed";
export type RunKind = "role" | "duck" | "own";

/** One subagent run, written only by the host to `<mainRoot>/.pi/pstack/runs.json`. */
export interface RunRecord {
	id: string;
	kind: RunKind;
	label: string;
	agent: string;
	model?: string;
	thinking?: string;
	readonly: boolean;
	readonlyHelper: boolean;
	background: boolean;
	cwd: string;
	worktree?: string;
	branch?: string;
	/** The epic's slug, for a role started by an epic. */
	epic?: string;
	story?: string;
	stage?: string;
	/** The main conversation's Pi session id, for an `own` run. */
	origin?: string;
	sessionFile: string;
	owner: Owner;
	state: RecordState;
	startedAt: number;
	endedAt?: number;
	lastActivity: number;
	lastTool?: string;
	/** A container in-place run's id in the volume (`<id>-<8 hex>`): its tree is /work/runs/<sandboxRunId>. */
	sandboxRunId?: string;
	/** The commit that run's next finish diffs against, as the container recorded it. */
	sandboxStart?: string;
	/** The host checkout that run's changes apply to: the main checkout or the session's linked worktree. */
	checkout?: string;
	/** The run has ended and its work has not reached the host: it is only in the container's volume, so it is never pruned. */
	bringBackPending?: true;
}

export const SESSIONS_DIR = ".pi/pstack/sessions";
export const SANDBOX_SESSIONS_DIR = "/work/.pstack/sessions";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const STATES: ReadonlySet<string> = new Set<RecordState>(["running", "finished", "cut-off", "dismissed"]);
const KINDS: ReadonlySet<string> = new Set<RunKind>(["role", "duck", "own"]);
const STRINGS = ["id", "label", "agent", "cwd", "sessionFile"] as const;
const OPTIONAL_STRINGS = ["model", "thinking", "worktree", "branch", "epic", "story", "stage", "origin", "lastTool"] as const;
const BOOLEANS = ["readonly", "readonlyHelper", "background"] as const;
const NUMBERS = ["startedAt", "lastActivity"] as const;
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

export const runsFile = (mainRoot: string): string => path.join(mainRoot, ".pi", "pstack", "runs.json");

/** Why the record cannot be used now: runs.json is there, and is not a list of runs or cannot be read. */
export const unreadableRuns = (mainRoot: string): string => `${runsFile(mainRoot)} could not be read as a list of runs`;

/**
 * True in the main session's own Pi, whose runs save their sessions and get records. A helper a subagent starts (depth
 * above 0, or any Pi inside a container) keeps `--no-session`, no record and ids of its own.
 */
export function savesRuns(env: NodeJS.ProcessEnv = process.env): boolean {
	return Number(env.PSTACK_DEPTH ?? 0) === 0 && env.PSTACK_IN_SANDBOX !== "1";
}

export function hostSessionFile(mainRoot: string, id: string): string {
	return path.join(mainRoot, SESSIONS_DIR, `${id}.jsonl`);
}

/** True when `file` is a bare file name directly inside `dir` (no subfolder, no `..`). */
function directlyInside(dir: string, file: string): boolean {
	const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
	const rel = path.relative(fold(path.resolve(dir)), fold(path.resolve(file)));
	return rel !== "" && rel !== ".." && !rel.includes(path.sep) && !rel.includes("/");
}

/** A run id is a plain token, so `<id>.jsonl` can only name a file, never a path. */
function safeId(id: string): boolean {
	return SAFE_ID.test(id) && id !== "." && !id.includes("..");
}

/**
 * The session file must be `<id>.jsonl` directly inside the sandbox sessions folder, or directly
 * inside the host sessions folder given as an absolute path.
 */
function sessionFileAllowed(mainRoot: string, id: string, file: string): boolean {
	const name = `${id}.jsonl`;
	const sandbox = path.posix.normalize(file);
	if (path.posix.dirname(sandbox) === SANDBOX_SESSIONS_DIR) return path.posix.basename(sandbox) === name;
	return (
		path.isAbsolute(file) &&
		path.basename(path.resolve(file)) === name &&
		directlyInside(path.join(mainRoot, SESSIONS_DIR), file)
	);
}

function isRecord(e: Record<string, unknown>, mainRoot: string, knownAgents: Set<string>): boolean {
	const owner = e.owner as Record<string, unknown> | null | undefined;
	return (
		STRINGS.every((k) => typeof e[k] === "string") &&
		OPTIONAL_STRINGS.every((k) => e[k] === undefined || typeof e[k] === "string") &&
		BOOLEANS.every((k) => typeof e[k] === "boolean") &&
		NUMBERS.every((k) => typeof e[k] === "number") &&
		(e.endedAt === undefined || typeof e.endedAt === "number") &&
		typeof owner === "object" &&
		owner !== null &&
		typeof owner.instance === "string" &&
		typeof owner.pid === "number" &&
		STATES.has(e.state as string) &&
		KINDS.has(e.kind as string) &&
		knownAgents.has(e.agent as string) &&
		safeId(e.id as string) &&
		sessionFileAllowed(mainRoot, e.id as string, e.sessionFile as string)
	);
}

/** The optional fields that tie a record to its container run, each kept only when valid: a bad one is dropped, not the record. */
function withValidSandboxFields(e: Record<string, unknown>): RunRecord {
	const r = { ...e } as unknown as RunRecord & Record<string, unknown>;
	const valid = {
		sandboxRunId: (v: unknown) => typeof v === "string" && v.startsWith(`${r.id}-`) && /^[0-9a-f]{8}$/.test(v.slice(r.id.length + 1)),
		sandboxStart: (v: unknown) => typeof v === "string" && FULL_SHA.test(v),
		checkout: (v: unknown) => typeof v === "string" && path.isAbsolute(v),
		bringBackPending: (v: unknown) => v === true,
	};
	for (const [key, ok] of Object.entries(valid)) if (key in r && !ok(r[key])) delete r[key];
	return r;
}

/**
 * Reads runs.json as untrusted data: an agent in the user's checkout could have edited it.
 * An entry with a wrong field, an unknown agent, state or kind, an id that is not a plain token,
 * or a session file other than `<id>.jsonl` directly inside a sessions folder is left out and named in `dropped` (its id, or `#<index>` when it has none).
 * A file that is not a JSON array, or that is there and cannot be read (after the short retry other reads get), gives no
 * runs and `dropped: ["runs.json"]`; a missing file gives no runs and drops nothing. A bad `sandboxRunId`, `sandboxStart`,
 * `checkout` or `bringBackPending` is left out of its record, which is kept. Never writes.
 */
export function loadRuns(mainRoot: string, knownAgents: Set<string>): { runs: RunRecord[]; dropped: string[] } {
	let text: string;
	try {
		text = withRetry(() => readFileSync(runsFile(mainRoot), "utf8"));
	} catch (error) {
		return { runs: [], dropped: (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : ["runs.json"] };
	}
	let entries: unknown;
	try {
		entries = JSON.parse(text);
	} catch {
		return { runs: [], dropped: ["runs.json"] };
	}
	if (!Array.isArray(entries)) return { runs: [], dropped: ["runs.json"] };
	const runs: RunRecord[] = [];
	const dropped: string[] = [];
	entries.forEach((e: unknown, i) => {
		const entry = typeof e === "object" && e !== null ? (e as Record<string, unknown>) : undefined;
		if (entry && isRecord(entry, mainRoot, knownAgents)) runs.push(withValidSandboxFields(entry));
		else dropped.push(typeof entry?.id === "string" ? entry.id : `#${i}`);
	});
	return { runs, dropped };
}

/** Loads the runs, applies `change` and writes the result, all under the runs lock. Returns what was written. */
export function updateRuns(
	mainRoot: string,
	knownAgents: Set<string>,
	change: (runs: RunRecord[]) => RunRecord[],
): RunRecord[] {
	return withLock(mainRoot, () => {
		const next = change(loadRuns(mainRoot, knownAgents).runs);
		writeJsonAtomic(runsFile(mainRoot), next);
		return next;
	});
}

/**
 * As updateRuns, except that a runs.json that is there and cannot be read is left alone: it throws instead of writing over
 * the records it holds.
 */
export function updateReadableRuns(mainRoot: string, knownAgents: Set<string>, change: (runs: RunRecord[]) => RunRecord[]): RunRecord[] {
	return withLock(mainRoot, () => {
		const { runs, dropped } = loadRuns(mainRoot, knownAgents);
		if (dropped.includes("runs.json")) throw new Error(unreadableRuns(mainRoot));
		const next = change(runs);
		writeJsonAtomic(runsFile(mainRoot), next);
		return next;
	});
}

const sameOwner = (a: Owner, b: Owner): boolean => a.instance === b.instance && a.pid === b.pid;

/**
 * Edits the first record `which` picks, under the runs lock. Returns the edited record; undefined, writing nothing, when it
 * picks none. Throws when runs.json is there and cannot be read.
 */
function changeOne(mainRoot: string, knownAgents: Set<string>, which: (r: RunRecord) => boolean, edit: (r: RunRecord) => RunRecord): RunRecord | undefined {
	return withLock(mainRoot, () => {
		const { runs, dropped } = loadRuns(mainRoot, knownAgents);
		if (dropped.includes("runs.json")) throw new Error(unreadableRuns(mainRoot));
		const target = runs.find(which);
		if (!target) return undefined;
		const next = edit(target);
		writeJsonAtomic(
			runsFile(mainRoot),
			runs.map((r) => (r === target ? next : r)),
		);
		return next;
	});
}

/** Runs nobody is driving: marked `cut-off`, or still `running` under an owner that is gone. */
export function cutOff(runs: RunRecord[], alive: (o: Owner) => boolean): RunRecord[] {
	return runs.filter((r) => r.state === "cut-off" || (r.state === "running" && !alive(r.owner)));
}

/**
 * Makes `me` the owner of a cut-off run, under the runs lock so two windows cannot both take it.
 * Returns the claimed record, or undefined when the run is missing or not cut off (nothing is written then).
 */
export function claimRun(
	mainRoot: string,
	knownAgents: Set<string>,
	id: string,
	me: Owner,
	alive: (o: Owner) => boolean,
): RunRecord | undefined {
	return withLock(mainRoot, () => {
		const { runs } = loadRuns(mainRoot, knownAgents);
		const target = runs.find((r) => r.id === id);
		if (!target || cutOff([target], alive).length === 0) return undefined;
		const claimed: RunRecord = { ...target, state: "running", owner: me };
		writeJsonAtomic(
			runsFile(mainRoot),
			runs.map((r) => (r === target ? claimed : r)),
		);
		return claimed;
	});
}

/** A run this window claimed did not start after all: its record is cut off again, so it can be offered or dismissed. */
export function releaseClaim(mainRoot: string, knownAgents: Set<string>, id: string, me: Owner): void {
	changeOne(mainRoot, knownAgents, (r) => r.id === id && r.state === "running" && sameOwner(r.owner, me), (r) => ({ ...r, state: "cut-off" }));
}

/**
 * Takes a cut-off own run to dismiss it, under the runs lock, so a run another window has continued meanwhile is left
 * alone (undefined, and nothing is written). A container in-place run's work is then still to be brought back.
 */
export function claimDismissal(
	mainRoot: string,
	knownAgents: Set<string>,
	id: string,
	me: Owner,
	alive: (o: Owner) => boolean,
	now: number,
): RunRecord | undefined {
	return changeOne(
		mainRoot,
		knownAgents,
		(r) => r.id === id && cutOff([r], alive).length > 0,
		(r) => ({ ...r, state: "dismissed", endedAt: r.endedAt ?? now, ...(r.sandboxRunId ? { owner: me, bringBackPending: true } : {}) }),
	);
}

/** Conversation `sessionId`'s own run whose work is still to be brought back, with no live window doing it. */
export function awaitsBringBack(r: RunRecord, sessionId: string, alive: (o: Owner) => boolean): boolean {
	return r.kind === "own" && r.origin === sessionId && r.bringBackPending === true && (r.state === "finished" || r.state === "dismissed") && !alive(r.owner);
}

/** Takes such a run to bring its work back, under the runs lock so two windows cannot both apply it. Undefined when it is taken. */
export function claimBringBack(
	mainRoot: string,
	knownAgents: Set<string>,
	id: string,
	sessionId: string,
	me: Owner,
	alive: (o: Owner) => boolean,
): RunRecord | undefined {
	return changeOne(mainRoot, knownAgents, (r) => r.id === id && awaitsBringBack(r, sessionId, alive), (r) => ({ ...r, owner: me }));
}

/** The run's work has reached the host. */
export function settleBringBack(mainRoot: string, knownAgents: Set<string>, id: string): void {
	changeOne(mainRoot, knownAgents, (r) => r.id === id && r.bringBackPending === true, ({ bringBackPending: _done, ...r }) => r);
}

/** A bring-back this window took has failed: the record goes back to its earlier owner, so it can be tried again. */
export function releaseBringBack(mainRoot: string, knownAgents: Set<string>, id: string, me: Owner, earlier: Owner): void {
	changeOne(mainRoot, knownAgents, (r) => r.id === id && r.bringBackPending === true && sameOwner(r.owner, me), (r) => ({ ...r, owner: earlier }));
}

/**
 * Why the main conversation `sessionId` cannot send a follow-up to run `id`, or undefined when it can: only to its own
 * run, once that has finished and its work has come back. The first reason that applies, in order. With `alive`, a run
 * still marked running under a window that is gone counts as cut off.
 */
export function canFollowUp(
	record: RunRecord | undefined,
	sessionId: string,
	id: string = record?.id ?? "",
	alive?: (o: Owner) => boolean,
): string | undefined {
	if (!record) return `no run ${id}`;
	// A role or duck has no origin: its own reason says why.
	if (record.origin !== sessionId && (record.kind === "own" || record.origin !== undefined)) return `${id} belongs to another conversation`;
	if (record.kind === "role") return `${id} is an epic role; the epic drives it`;
	if (record.kind === "duck") return `${id} is a rubber duck`;
	const live = alive ?? (() => true);
	const cut = cutOff([record], live).length > 0;
	// Ended, with its work still coming back: a follow-up would edit the tree while the host takes the changes from it.
	const comingBack = record.bringBackPending === true && live(record.owner);
	if ((record.state === "running" && !cut) || comingBack) return `${id} is still running`;
	if (cut) return `${id} was cut off; use /resume-agents`;
	if (record.state === "dismissed") return `${id} was dismissed`;
	return undefined;
}

/**
 * Takes a finished own run of conversation `sessionId` for a follow-up: under the runs lock it moves the record from
 * `finished` to `running`, owned by `me`, so a second follow-up to it is refused. Returns the claimed record, or why not
 * (nothing is written then). A runs.json that cannot be read is left alone.
 */
export function claimFollowUp(
	mainRoot: string,
	knownAgents: Set<string>,
	id: string,
	sessionId: string,
	me: Owner,
	alive?: (o: Owner) => boolean,
): RunRecord | string {
	return withLock(mainRoot, () => {
		const { runs, dropped } = loadRuns(mainRoot, knownAgents);
		if (dropped.includes("runs.json")) return unreadableRuns(mainRoot);
		const target = runs.find((r) => r.id === id);
		const refused = canFollowUp(target, sessionId, id, alive);
		if (refused !== undefined || !target) return refused ?? `no run ${id}`;
		const claimed: RunRecord = { ...target, state: "running", owner: me };
		writeJsonAtomic(
			runsFile(mainRoot),
			runs.map((r) => (r === target ? claimed : r)),
		);
		return claimed;
	});
}

/**
 * Puts a follow-up's record back to `finished` when its run could not start: the earlier answer still stands. Only a
 * record this window still holds as running is changed.
 */
export function releaseFollowUp(mainRoot: string, knownAgents: Set<string>, id: string, me: Owner): void {
	changeOne(
		mainRoot,
		knownAgents,
		(r) => r.id === id && r.state === "running" && sameOwner(r.owner, me),
		(r) => ({ ...r, state: "finished", endedAt: r.endedAt ?? Date.now() }),
	);
}

/**
 * Splits runs into those to keep and those to remove. An epic's role is removed once its epic is done;
 * any other run once it is `finished` or `dismissed` and ended more than 7 days before `now`. A run whose work has not
 * come back to the host is always kept: its work is only in the volume.
 * Deletes nothing: the caller removes the records and their session files.
 */
export function prune(
	runs: RunRecord[],
	now: number,
	epicDone: (slug: string) => boolean,
): { keep: RunRecord[]; remove: RunRecord[] } {
	const expired = (r: RunRecord): boolean => {
		if (r.bringBackPending) return false;
		if (r.kind === "role" && r.epic !== undefined) return epicDone(r.epic);
		const ended = r.state === "finished" || r.state === "dismissed";
		return ended && r.endedAt !== undefined && r.endedAt < now - RETENTION_MS;
	};
	const keep: RunRecord[] = [];
	const remove: RunRecord[] = [];
	for (const r of runs) (expired(r) ? remove : keep).push(r);
	return { keep, remove };
}
