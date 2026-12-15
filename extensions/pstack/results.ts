import { Type, type Static, type TSchema } from "typebox";
import type { SandboxMode } from "./sandbox.ts";
import type { ResultKind } from "./steps.ts";
import type { WorkflowConfig } from "./workflow.ts";

export const FindingSchema = Type.Object({
	title: Type.String(),
	severity: Type.Union([Type.Literal("blocker"), Type.Literal("note")]),
	proven: Type.Boolean(),
	command: Type.Optional(Type.String()),
	excerpt: Type.Optional(Type.String()),
	location: Type.Optional(Type.String()),
	change: Type.Optional(Type.String()),
});
export type Finding = Static<typeof FindingSchema>;

export const ReviewResultSchema = Type.Object({
	verdict: Type.Union([Type.Literal("pass"), Type.Literal("fail")]),
	findings: Type.Array(FindingSchema),
});
export type ReviewResult = Static<typeof ReviewResultSchema>;

export const HarnessCaseSchema = Type.Object({
	what: Type.String(),
	simulates: Type.String(),
	evidence: Type.String(),
	whyNotNone: Type.String(),
	size: Type.String(),
	location: Type.String(),
});
export type HarnessCase = Static<typeof HarnessCaseSchema>;

export const PlanResultSchema = Type.Object({
	summary: Type.String(),
	proofMethod: Type.Union([Type.Literal("local"), Type.Literal("sandbox"), Type.Literal("none")]),
	proofDetail: Type.String(),
	sandboxTarget: Type.Optional(Type.String()),
	ports: Type.Array(Type.Number()),
	harness: Type.Optional(HarnessCaseSchema),
});
export type PlanResult = Static<typeof PlanResultSchema>;

export const TestsResultSchema = Type.Object({ command: Type.String() });
export type TestsResult = Static<typeof TestsResultSchema>;

export const CodeResultSchema = Type.Object({ testWrong: Type.Optional(Type.String()) });
export type CodeResult = Static<typeof CodeResultSchema>;

export const ProofResultSchema = Type.Object({
	ok: Type.Boolean(),
	method: Type.Union([Type.Literal("local"), Type.Literal("sandbox")]),
	steps: Type.Array(Type.Object({ command: Type.String(), output: Type.String() })),
	behavior: Type.String(),
	artifacts: Type.Array(Type.String()),
});
export type ProofResult = Static<typeof ProofResultSchema>;

export const StorySpecSchema = Type.Object({
	id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" }),
	title: Type.String(),
	acceptance: Type.Array(Type.String()),
	dependsOn: Type.Array(Type.String()),
});

export const StoriesResultSchema = Type.Object({ stories: Type.Array(StorySpecSchema) });
export type StoriesResult = Static<typeof StoriesResultSchema>;

export const IssueDraftSchema = Type.Object({ title: Type.String({ minLength: 1 }), body: Type.String() });
export type IssueDraft = Static<typeof IssueDraftSchema>;

/** The issue writer's drafts: the extension creates the issues from them, with the user's credentials. */
export const IssuesResultSchema = Type.Object({
	epic: IssueDraftSchema,
	stories: Type.Record(Type.String(), IssueDraftSchema),
});
export type IssuesResult = Static<typeof IssuesResultSchema>;

export const CuratorResultSchema = Type.Object({
	edits: Type.Array(Type.Object({ role: Type.String(), content: Type.String(), why: Type.Optional(Type.String()) })),
});
export type CuratorResult = Static<typeof CuratorResultSchema>;

export const DoneResultSchema = Type.Object({ summary: Type.String() });
export type DoneResult = Static<typeof DoneResultSchema>;

export const DuckResultSchema = Type.Object({
	verdict: Type.Union([Type.Literal("agree"), Type.Literal("disagree"), Type.Literal("unsure")]),
	concerns: Type.Array(Type.String()),
	missedOptions: Type.Array(Type.String()),
	alternative: Type.Optional(Type.String()),
});
export type DuckResult = Static<typeof DuckResultSchema>;

/** A role's result for a step of the epic, by step id. */
export type StageResult = { stage: string; data: unknown };

export function schemaForResult(kind: ResultKind): TSchema {
	switch (kind) {
		case "done":
			return DoneResultSchema;
		case "review":
			return ReviewResultSchema;
		case "stories":
			return StoriesResultSchema;
		case "issues":
			return IssuesResultSchema;
		case "plan":
			return PlanResultSchema;
		case "tests":
			return TestsResultSchema;
		case "code":
			return CodeResultSchema;
		case "proof":
			return ProofResultSchema;
		case "curator":
			return CuratorResultSchema;
		case "duck":
			return DuckResultSchema;
	}
}

/** A local proof that starts a container or a cluster. Bare "compose" is left out: it is a common function name. */
export const CONTAINER_PROOF =
	/\b(docker|podman|nerdctl|buildah)|\b(docker|podman)[- ]compose\b|\bcompose\s+(up|run|exec|build|-f)\b|\bcompose\.ya?ml\b|\btestcontainers?\b|\bminikube\b|\bkubectl\b|\bkind\s+(create|load)\b/i;

const NO_ENGINE = "needs a container engine, which isolated agents do not have";

/** In a container epic a sandbox proof, or a local one that starts a container, cannot run: it becomes none with the fixed reason. */
export function gatePlan(plan: PlanResult, mode: SandboxMode): PlanResult {
	if (mode !== "container") return plan;
	const needsEngine = plan.proofMethod === "sandbox" || (plan.proofMethod === "local" && CONTAINER_PROOF.test(plan.proofDetail));
	return needsEngine ? { ...plan, proofMethod: "none", proofDetail: NO_ENGINE, sandboxTarget: undefined } : plan;
}

/** The plan as it will be stored (gated for the epic's mode) and what is wrong with it. */
export function validatePlan(plan: PlanResult, config: WorkflowConfig, mode: SandboxMode): { plan: PlanResult; problems: string[] } {
	plan = gatePlan(plan, mode);
	const problems: string[] = [];
	const detail = plan.proofDetail.trim();
	if (plan.proofMethod === "none" && !detail) problems.push("proofMethod none needs a reason in proofDetail");
	if (plan.proofMethod === "local" && !detail) problems.push("proofMethod local needs the command in proofDetail");
	if (plan.proofMethod === "sandbox") {
		const target = plan.sandboxTarget?.trim();
		if (!target) {
			problems.push("proofMethod sandbox needs a sandboxTarget");
		} else if (!Object.values(config.sandboxes).some((targets) => targets.includes(target))) {
			problems.push(`sandboxTarget ${target} is not listed in the configured sandboxes`);
		}
	}
	if (plan.harness) {
		for (const [field, value] of Object.entries(plan.harness)) {
			if (!value.trim()) problems.push(`harness case is incomplete: ${field} is empty`);
		}
	}
	return { plan, problems };
}
