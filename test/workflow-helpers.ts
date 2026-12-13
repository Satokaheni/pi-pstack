import { legacyFields, type Step, type Steps } from "../extensions/pstack/steps.ts";
import type { WorkflowConfig } from "../extensions/pstack/workflow.ts";

/** The design's "small imported workflow": plan, code, a lint check, one review, proof and the PR. */
export const SMALL: Steps = {
	project: [{ id: "approval", kind: "approval", sizes: ["small", "epic"] }],
	story: [
		{ id: "plan", kind: "plan", agent: "planner", sizes: ["small", "epic"], rounds: 2 },
		{ id: "code", kind: "write", agent: "coder", tested: true, rounds: 3 },
		{ id: "lint", kind: "check", command: "npm run lint", onFail: "code" },
		{ id: "review", kind: "review", agent: "reviewer", onFail: "code", rerunTests: true },
		{ id: "proof", kind: "proof", agent: "runtime-prover", onFail: "code", afterFix: "return", sizes: ["small", "epic"] },
		{ id: "pr", kind: "pr" },
	],
};

export function withSteps(config: WorkflowConfig, steps: Steps): WorkflowConfig {
	const copy = structuredClone(steps);
	return { ...config, steps: copy, ...legacyFields(copy) };
}

export function withoutStep(config: WorkflowConfig, id: string): WorkflowConfig {
	const drop = (list: Step[]) => list.filter((step) => step.id !== id);
	return withSteps(config, { project: drop(config.steps.project), story: drop(config.steps.story) });
}

export function patchStep(config: WorkflowConfig, id: string, patch: Partial<Step>): WorkflowConfig {
	const edit = (list: Step[]) => list.map((step) => (step.id === id ? { ...step, ...patch } : step));
	return withSteps(config, { project: edit(config.steps.project), story: edit(config.steps.story) });
}
