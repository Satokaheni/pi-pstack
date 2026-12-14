// What the orchestrator can spawn now, and the spawn refusals beyond checkSpawn. Pure: reads the epic and the live role runs.
import { checkSpawn, readyStories, waitingOnMerge, type EpicState } from "./epic.ts";
import type { StageKey, WorkflowConfig } from "./workflow.ts";

/** A live role run, by run id. */
export interface RoleRun {
	role: string;
	stage: StageKey;
	story?: string;
}

/** What the next-step logic reads. */
export interface Board {
	state: EpicState;
	config: WorkflowConfig;
	auto: boolean;
	mergedPrs: ReadonlySet<string>;
	roleRuns: ReadonlyMap<string, RoleRun>;
}

const EPIC_STAGE: Partial<Record<string, StageKey>> = {
	spec: "spec",
	"spec-review": "spec-review",
	split: "split",
	issues: "issues",
	curate: "curator",
};

export function stageOfRole(config: WorkflowConfig, role: string): StageKey | undefined {
	for (const [stage, value] of Object.entries(config.roles)) {
		if (Array.isArray(value) ? value.includes(role) : value === role) return stage as StageKey;
	}
	return undefined;
}

const roleNames = (config: WorkflowConfig, stage: StageKey): string[] => [config.roles[stage]].flat();

/** A small epic's plan runs before approval, so auto mode approves only once the plan review has passed. */
export const planPending = (state: EpicState): boolean =>
	state.size === "small" && Object.values(state.stories).some((s) => s.stage === "impl" || s.stage === "impl-review");

/** Interrogator roles that neither run nor reported on the story this round. */
export function interrogatorsLeft(board: Board, story: string): string[] {
	const s = board.state.stories[story];
	const live = [...board.roleRuns.values()].filter((r) => r.story === story).map((r) => r.role);
	return board.config.roles.interrogate.filter((role) => !live.includes(role) && !s.interrogateResults.some((r) => r.role === role));
}

/** Spawn refusals beyond `checkSpawn`: dependencies not merged yet, and one live run per interrogator role. */
export function spawnProblem(board: Board, stage: StageKey, story: string | undefined, role: string): string | undefined {
	if (story === undefined) return undefined;
	const s = board.state.stories[story];
	const unmerged = s.started ? undefined : waitingOnMerge(board.state, board.mergedPrs)[story];
	if (unmerged) return `Story ${story} depends on several stories, so it starts after the user merges their PRs: ${unmerged.join(", ")}. Nothing here merges.`;
	if (stage !== "interrogate") return undefined;
	const live = [...board.roleRuns].find(([, r]) => r.role === role && r.story === story);
	if (live) return `${role} is already running on story ${story} (${live[0]}). Wait for its result.`;
	if (s.interrogateResults.some((r) => r.role === role)) {
		return `${role} already reported on story ${story} this round. Spawn ${interrogatorsLeft(board, story).join(" and ") || "nothing: the round is decided"}.`;
	}
	return undefined;
}

function busyPorts(state: EpicState): Set<number> {
	const ports = Object.values(state.stories)
		.filter((s) => s.stage === "proof" && s.running.length > 0)
		.flatMap((s) => s.plan?.ports ?? []);
	return new Set(ports);
}

/** What the orchestrator can spawn now, what waits, and why. */
export function nextSteps(board: Board): string {
	const { state, config, auto } = board;
	const merged = board.mergedPrs;
	if (state.phase === "done") return "Next: nothing. The epic is done.";
	const epicStage = EPIC_STAGE[state.phase];
	if (epicStage) {
		const check = checkSpawn(state, config, epicStage, undefined, auto);
		return check.ok ? `Next: spawn ${roleNames(config, epicStage).join(" and ")} (${epicStage}).` : `Next: ${check.reason}`;
	}
	const items: string[] = [];
	for (const id of readyStories(state, config, merged, busyPorts(state), auto)) {
		const stage = state.stories[id].stage as StageKey;
		const roles = stage === "interrogate" ? interrogatorsLeft(board, id) : roleNames(config, stage);
		items.push(`story ${id}: spawn ${roles.join(" and ")} (${stage})`);
	}
	for (const [id, urls] of Object.entries(waitingOnMerge(state, merged))) items.push(`story ${id} waits for the user to merge ${urls.join(", ")}`);
	for (const id of state.order) {
		const s = state.stories[id];
		if (s.testsPending) items.push(`story ${id}: tests running`);
		if (s.checkPending) items.push(`story ${id}: ${s.stage} check running`);
		if (s.running.length > 0) items.push(`story ${id}: ${s.stage} running (${s.running.join(", ")})`);
		if (s.stage === "stuck") items.push(`story ${id} is stuck: ${s.stuckReason ?? "a loop hit its limit"}`);
	}
	if (state.phase === "awaiting-approval" && !state.approved && !auto && !planPending(state)) items.push("the plan waits for the user to type /approve");
	if (items.length === 0) return "Next: nothing can start now.";
	return ["Next:", ...items.map((item) => `- ${item}`)].join("\n");
}
