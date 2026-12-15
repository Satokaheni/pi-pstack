// What the orchestrator can spawn now, and the spawn refusals beyond checkSpawn. Pure: reads the epic and the live role runs.
import { checkSpawn, readyStories, stepForPhase, waitingOnCutOff, waitingOnMerge, type EpicState } from "./epic.ts";
import { agentsOf, findStep, preApprovalSteps, type Step, type Steps } from "./steps.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** A live role run, by run id. */
export interface RoleRun {
	role: string;
	stage: string;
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

/** The ids of the steps that name `role` as an agent, project steps first. */
export function stepsOfRole(steps: Steps, role: string): string[] {
	return [...steps.project, ...steps.story].filter((step) => agentsOf(step).includes(role)).map((step) => step.id);
}

const isPanel = (step: Step | undefined): step is Step => step !== undefined && agentsOf(step).length > 1;

/** A small epic's plan runs before approval, so auto mode approves only once the plan review has passed. */
export const planPending = (state: EpicState): boolean => {
	const early = preApprovalSteps(state.steps, state.size);
	return Object.values(state.stories).some((s) => early.includes(s.stage));
};

/** At a panel review step: the panel's roles that neither run nor reported on the story this round. Otherwise none. */
export function panelLeft(board: Board, story: string): string[] {
	const s = board.state.stories[story];
	const step = findStep(board.state.steps, s.stage);
	if (!isPanel(step)) return [];
	const live = [...board.roleRuns.values()].filter((r) => r.story === story).map((r) => r.role);
	return agentsOf(step).filter((role) => !live.includes(role) && !s.interrogateResults.some((r) => r.role === role));
}

/** Spawn refusals beyond `checkSpawn`: dependencies not merged yet, and one live run per panel role. */
export function spawnProblem(board: Board, stage: string, story: string | undefined, role: string): string | undefined {
	if (story === undefined) return undefined;
	const s = board.state.stories[story];
	const unmerged = s.started ? undefined : waitingOnMerge(board.state, board.mergedPrs)[story];
	if (unmerged) return `Story ${story} depends on several stories, so it starts after the user merges their PRs: ${unmerged.join(", ")}. Nothing here merges.`;
	if (!isPanel(findStep(board.state.steps, stage))) return undefined;
	const live = [...board.roleRuns].find(([, r]) => r.role === role && r.story === story);
	if (live) return `${role} is already running on story ${story} (${live[0]}). Wait for its result.`;
	if (s.interrogateResults.some((r) => r.role === role)) {
		return `${role} already reported on story ${story} this round. Spawn ${panelLeft(board, story).join(" and ") || "nothing: the round is decided"}.`;
	}
	return undefined;
}

function busyPorts(state: EpicState): Set<number> {
	const ports = Object.values(state.stories)
		.filter((s) => findStep(state.steps, s.stage)?.kind === "proof" && s.running.length > 0)
		.flatMap((s) => s.plan?.ports ?? []);
	return new Set(ports);
}

/**
 * What the epic waits on the user for, as a label for herdr's blocked state: /approve, a stuck story's /story, or the
 * choice for a cut-off role (/resume-agents). The first that applies, in that order. Undefined when nothing waits on the user.
 */
export function waitingOnUser(state: EpicState, auto: boolean): string | undefined {
	if (state.phase === "done") return undefined;
	const name = `epic ${state.name}`;
	if (state.phase === "awaiting-approval" && !state.approved && !auto && !planPending(state)) return `${name}: waiting for /approve`;
	const stuck = state.order.find((id) => state.stories[id].stage === "stuck");
	if (stuck !== undefined) return `${name}: story ${stuck} is stuck, waiting for /story`;
	if (state.cutOff?.length) return `${name}: ${waitingOnCutOff(state, stepForPhase(state, state.phase)?.id ?? state.phase, undefined)}`;
	const cut = state.order.find((id) => state.stories[id].cutOff?.length);
	if (cut !== undefined) return `${name}: ${waitingOnCutOff(state, state.stories[cut].stage, cut)}`;
	return undefined;
}

/** What the orchestrator can spawn now, what waits, and why. */
export function nextSteps(board: Board): string {
	const { state, config, auto } = board;
	const merged = board.mergedPrs;
	if (state.phase === "done") return "Next: nothing. The epic is done.";
	const epicStep = stepForPhase(state, state.phase);
	if (epicStep) {
		const check = checkSpawn(state, config, epicStep.id, undefined, auto);
		return check.ok ? `Next: spawn ${agentsOf(epicStep).join(" and ")} (${epicStep.id}).` : `Next: ${check.reason}`;
	}
	const items: string[] = [];
	for (const id of readyStories(state, config, merged, busyPorts(state), auto)) {
		const stage = state.stories[id].stage;
		const step = findStep(state.steps, stage) as Step;
		const roles = isPanel(step) ? panelLeft(board, id) : agentsOf(step);
		items.push(`story ${id}: spawn ${roles.join(" and ")} (${stage})`);
	}
	for (const [id, urls] of Object.entries(waitingOnMerge(state, merged))) items.push(`story ${id} waits for the user to merge ${urls.join(", ")}`);
	for (const id of state.order) {
		const s = state.stories[id];
		if (s.testsPending) items.push(`story ${id}: tests running`);
		if (s.checkPending) items.push(`story ${id}: ${s.stage} check running`);
		if (s.cutOff?.length) items.push(`story ${id}: ${waitingOnCutOff(state, s.stage, id)}`);
		else if (s.running.length > 0) items.push(`story ${id}: ${s.stage} running (${s.running.join(", ")})`);
		if (s.stage === "stuck") items.push(`story ${id} is stuck: ${s.stuckReason ?? "a loop hit its limit"}`);
	}
	if (state.phase === "awaiting-approval" && !state.approved && !auto && !planPending(state)) items.push("the plan waits for the user to type /approve");
	if (items.length === 0) return "Next: nothing can start now.";
	return ["Next:", ...items.map((item) => `- ${item}`)].join("\n");
}
