export type EpicSize = "tiny" | "small" | "epic";

export type StepKind = "spec" | "review" | "split" | "approval" | "issues" | "curate" | "plan" | "write" | "check" | "proof" | "pr";

/** The shape a step's agent submits, named for the result schema it is checked against. */
export type ResultKind = "done" | "review" | "stories" | "issues" | "plan" | "tests" | "code" | "proof" | "curator" | "duck";

const RESULT_KINDS: readonly ResultKind[] = ["done", "review", "stories", "issues", "plan", "tests", "code", "proof", "curator", "duck"];

export const isResultKind = (value: string | undefined): value is ResultKind => RESULT_KINDS.includes(value as ResultKind);

export interface Step {
	id: string;
	kind: StepKind;
	agent?: string | string[];
	onFail?: string;
	rounds?: number;
	afterFix?: "walk" | "return";
	tested?: boolean;
	rerunTests?: boolean;
	sizes?: EpicSize[];
	when?: "risky";
	command?: string;
	purpose?: "tests" | "code" | "cleanup";
	sendBackTo?: string;
}

export interface Steps {
	project: Step[];
	story: Step[];
}

export const DEFAULT_ROUNDS = 3;

/** Phase and stage names the engine uses for itself, so no step may take them. */
export const RESERVED_IDS: ReadonlySet<string> = new Set(["awaiting-approval", "running", "curate", "done", "stuck", "dropped", "blocked", "duck"]);

export const DEFAULT_STEPS: Steps = {
	project: [
		{ id: "spec", kind: "spec", agent: "spec-planner", sizes: ["epic"], rounds: 3 },
		{ id: "spec-review", kind: "review", agent: "spec-reviewer", onFail: "spec", sizes: ["epic"] },
		{ id: "split", kind: "split", agent: "story-splitter", sizes: ["epic"] },
		{ id: "approval", kind: "approval", sizes: ["small", "epic"] },
		{ id: "issues", kind: "issues", agent: "issue-writer", sizes: ["epic"] },
		{ id: "curator", kind: "curate", agent: "curator" },
	],
	story: [
		{ id: "impl", kind: "plan", agent: "impl-planner", sizes: ["small", "epic"], rounds: 3 },
		{ id: "impl-review", kind: "review", agent: "impl-reviewer", onFail: "impl", sizes: ["small", "epic"] },
		{ id: "tests", kind: "write", agent: "test-writer", purpose: "tests", rounds: 3, sizes: ["small", "epic"] },
		{ id: "tests-review", kind: "review", agent: "test-reviewer", onFail: "tests", rerunTests: true, sizes: ["small", "epic"] },
		{ id: "code", kind: "write", agent: "code-writer", tested: true, rounds: 3, sendBackTo: "tests-review" },
		{ id: "code-review", kind: "review", agent: "code-reviewer", onFail: "code", rerunTests: true },
		{ id: "proof", kind: "proof", agent: "runtime-prover", onFail: "code", afterFix: "return", rounds: 3, sizes: ["small", "epic"] },
		{ id: "deslop", kind: "write", agent: "deslopper", purpose: "cleanup", tested: true, onFail: "code", sizes: ["small", "epic"] },
		{ id: "thermo", kind: "review", agent: "thermonuclear-reviewer", onFail: "code", afterFix: "return", rounds: 3, sizes: ["small", "epic"] },
		{
			id: "interrogate",
			kind: "review",
			agent: ["interrogator-a", "interrogator-b"],
			onFail: "code",
			afterFix: "return",
			rounds: 2,
			rerunTests: true,
			sizes: ["small", "epic"],
			when: "risky",
		},
		{ id: "pr", kind: "pr" },
	],
};

const PROJECT_KINDS: ReadonlySet<StepKind> = new Set(["spec", "review", "split", "approval", "issues", "curate"]);
const STORY_KINDS: ReadonlySet<StepKind> = new Set(["plan", "review", "write", "check", "proof", "pr"]);
const AGENTLESS_KINDS: ReadonlySet<StepKind> = new Set(["approval", "check", "pr"]);
/** Kinds that send failed work back to an earlier step. */
export const FAILING_KINDS: ReadonlySet<StepKind> = new Set(["review", "check", "proof"]);
/** Kinds that can take failed work back. */
const FIXING_KINDS: ReadonlySet<StepKind> = new Set(["write", "plan", "spec"]);
const ONE_PER_WORKFLOW: readonly StepKind[] = ["split", "issues", "curate"];
const SIZES: readonly EpicSize[] = ["tiny", "small", "epic"];
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const agentsOf = (step: Step): string[] => (step.agent === undefined ? [] : typeof step.agent === "string" ? [step.agent] : step.agent);

export const roundsOf = (step: Step): number => step.rounds ?? DEFAULT_ROUNDS;

export const appliesTo = (step: Step, size: EpicSize, risky: boolean): boolean =>
	(step.sizes === undefined || step.sizes.includes(size)) && (step.when !== "risky" || risky);

export function findStep(steps: Steps, id: string): Step | undefined {
	return steps.project.find((step) => step.id === id) ?? steps.story.find((step) => step.id === id);
}

function stepOf(steps: Steps, id: string): Step {
	const step = findStep(steps, id);
	if (!step) throw new Error(`unknown workflow step ${id}`);
	return step;
}

/** Where a failure at this step sends the work. */
export function failTarget(steps: Steps, id: string): string {
	const step = stepOf(steps, id);
	return FAILING_KINDS.has(step.kind) || step.kind === "write" ? step.onFail ?? id : id;
}

/** The step whose round counter a failure at this step charges. */
export function counterFor(steps: Steps, id: string): string {
	return stepOf(steps, id).afterFix === "return" ? id : failTarget(steps, id);
}

/**
 * The story steps that may run while the epic awaits approval. For a small epic the approval report is the story's plan:
 * the first plan step, and the review steps right after it that send work back to it. Every other size: none.
 */
export function preApprovalSteps(steps: Steps, size: EpicSize): string[] {
	if (size !== "small") return [];
	const story = steps.story.filter((step) => appliesTo(step, size, true));
	const planAt = story.findIndex((step) => step.kind === "plan");
	if (planAt < 0) return [];
	const plan = story[planAt];
	const reviews = story.slice(planAt + 1);
	const end = reviews.findIndex((step) => step.kind !== "review" || step.onFail !== plan.id);
	return [plan.id, ...reviews.slice(0, end < 0 ? reviews.length : end).map((step) => step.id)];
}

/** The ids `/replan` can send a plan awaiting approval back to: the spec and split steps before the approval step. */
export function replanTargets(steps: Steps): string[] {
	const approvalAt = steps.project.findIndex((step) => step.kind === "approval");
	return steps.project.slice(0, approvalAt < 0 ? 0 : approvalAt).filter((step) => step.kind === "spec" || step.kind === "split").map((step) => step.id);
}

export function phaseOf(step: Step): string {
	if (step.kind === "approval") return "awaiting-approval";
	if (step.kind === "curate") return "curate";
	return step.id;
}

export function resultKindOf(step: Step): ResultKind | undefined {
	switch (step.kind) {
		case "spec":
			return "done";
		case "review":
			return "review";
		case "split":
			return "stories";
		case "issues":
			return "issues";
		case "curate":
			return "curator";
		case "plan":
			return "plan";
		case "write":
			return step.purpose === "tests" ? "tests" : step.purpose === "cleanup" ? "done" : "code";
		case "proof":
			return "proof";
		default:
			return undefined;
	}
}

function listProblems(list: Step[], name: "project" | "story"): string[] {
	const problems: string[] = [];
	const allowed = name === "project" ? PROJECT_KINDS : STORY_KINDS;
	list.forEach((step, index) => {
		const { id, kind } = step;
		const earlier = list.slice(0, index);
		const say = (rule: string) => problems.push(`${id}: ${rule}`);
		if (!ID_PATTERN.test(id)) say("step ids use lowercase letters, digits and dashes, and start with a letter or digit");
		if (RESERVED_IDS.has(id)) say("reserved step id (pstack uses it for a phase or stage)");
		if (!allowed.has(kind)) say(`${kind} is a ${name === "project" ? "story" : "project"} step kind, not a ${name} one`);

		const agents = agentsOf(step);
		if (AGENTLESS_KINDS.has(kind)) {
			if (step.agent !== undefined) say(`a ${kind} step has no agent`);
		} else if (agents.length === 0) say(`a ${kind} step needs an agent`);
		if (agents.some((agent) => agent.trim() === "")) say("an agent name must not be empty");
		if (Array.isArray(step.agent) && kind !== "review") say("only a review step can name a list of agents");
		else if (Array.isArray(step.agent) && name === "project") say("only a story review step can name a list of agents: panels are story-only");
		const twice = agents.filter((agent, i) => agents.indexOf(agent) !== i);
		if (twice.length > 0) say(`agent ${[...new Set(twice)].join(", ")} is named twice: a panel names each role once`);

		if (step.onFail === undefined) {
			if (FAILING_KINDS.has(kind)) say(`a ${kind} step needs onFail`);
		} else if (!FAILING_KINDS.has(kind) && kind !== "write") say("onFail is only for review, check, proof and write steps");
		else {
			const target = list.slice(0, kind === "write" ? index + 1 : index).find((s) => s.id === step.onFail);
			if (!target || !FIXING_KINDS.has(target.kind)) {
				say(`onFail "${step.onFail}" must name ${kind === "write" ? "this step or " : ""}an earlier write, plan or spec step in the ${name} list`);
			}
		}

		if (step.sendBackTo !== undefined) {
			if (kind !== "write" || (step.purpose ?? "code") !== "code") say("sendBackTo is only for write steps with purpose code");
			else if (!earlier.some((s) => s.id === step.sendBackTo && s.kind === "review")) say(`sendBackTo "${step.sendBackTo}" must name an earlier review step`);
		}

		if (kind === "check" && step.command === undefined) say("a check step needs a command");
		if (kind !== "check" && step.command !== undefined) say("command is only for check steps");
		if (kind !== "write" && step.tested !== undefined) say("tested is only for write steps");
		if (kind !== "write" && step.purpose !== undefined) say("purpose is only for write steps");
		if (kind !== "review" && step.rerunTests !== undefined) say("rerunTests is only for review steps");
		if (!FAILING_KINDS.has(kind) && step.afterFix !== undefined) say("afterFix is only for review, check and proof steps");
		if (step.rounds !== undefined && step.rounds < 1) say("rounds must be at least 1");
		if (step.sizes?.length === 0) say("sizes must not be empty: leave it out to run for every size");
		if (kind === "pr" && step.sizes !== undefined) say("sizes is not allowed on the pr step: every size opens a PR");
		if (step.when !== undefined && (name === "project" || kind === "plan" || kind === "pr")) say(`when is not allowed on a ${name === "project" ? "project" : kind} step`);
	});
	return problems;
}

/** The shape and safety rules a workflow must pass to load. Each problem names the step and the rule. */
export function workflowProblems(steps: Steps): string[] {
	const problems = [...listProblems(steps.project, "project"), ...listProblems(steps.story, "story")];
	const all = [...steps.project, ...steps.story];

	const seen = new Set<string>();
	for (const { id } of all) {
		if (seen.has(id)) problems.push(`${id}: duplicate step id`);
		seen.add(id);
	}

	const prs = steps.story.filter((s) => s.kind === "pr");
	if (prs.length !== 1 || steps.story.at(-1)?.kind !== "pr") {
		problems.push(`${prs.map((s) => s.id).join(", ") || "story"}: the story list must end in exactly one pr step`);
	}

	// Rule 2: proof before the PR.
	const prAt = steps.story.findIndex((s) => s.kind === "pr");
	const beforePr = prAt < 0 ? steps.story : steps.story.slice(0, prAt);
	for (const size of ["small", "epic"] as const) {
		const runs = (s: Step) => appliesTo(s, size, false);
		const planAt = beforePr.findIndex((s) => s.kind === "plan" && runs(s));
		if (planAt < 0 || !beforePr.slice(planAt + 1).some((s) => s.kind === "proof" && runs(s))) {
			problems.push(`${prs[0]?.id ?? "story"}: proof before the PR (rule 2): for size ${size}, the story list needs a plan step and then a proof step before the pr step`);
		}
	}

	// Every size runs some story step besides the PR, or its stories would sit at the pr step with nothing to push.
	for (const size of SIZES) {
		if (!steps.story.some((s) => s.kind !== "pr" && appliesTo(s, size, false))) {
			problems.push(`${prs[0]?.id ?? "story"}: for size ${size}, no story step but the pr step runs, so a story would have nothing to push`);
		}
	}

	// A new story starts at its first step before any role has made its worktree, so a check there would have nothing to run in.
	const startsAtCheck = new Map<string, EpicSize[]>();
	for (const size of SIZES) {
		const first = steps.story.find((s) => appliesTo(s, size, false));
		if (first?.kind === "check") startsAtCheck.set(first.id, [...(startsAtCheck.get(first.id) ?? []), size]);
	}
	for (const [id, sizes] of startsAtCheck) {
		problems.push(`${id}: a story can't start at a check: for size ${sizes.join(" and ")} it is the first story step, but a new story has no worktree and no work to check until a role runs`);
	}

	// Rule 3: proof before cleanup, for every size and for risky stories and the rest.
	const early = new Map<string, Set<string>>();
	for (const size of ["small", "epic"] as const) {
		for (const risky of [false, true]) {
			let proven = false;
			for (const s of steps.story) {
				if (!appliesTo(s, size, risky)) continue;
				if (s.kind === "proof") proven = true;
				if (s.kind === "write" && s.purpose === "cleanup" && !proven) early.set(s.id, (early.get(s.id) ?? new Set()).add(size));
			}
		}
	}
	for (const [id, sizes] of early) {
		problems.push(`${id}: proof before cleanup (rule 3): for size ${[...sizes].join(" and ")}, a cleanup step must come after a proof step that runs`);
	}
	for (const s of steps.story) {
		if (s.kind === "write" && s.purpose === "cleanup" && appliesTo(s, "tiny", true)) {
			problems.push(`${s.id}: proof before cleanup (rule 3): a cleanup step can't run for size tiny, which has no proof; set its sizes to small and epic`);
		}
	}

	// Failed work never moves to a step that doesn't run for the story.
	for (const list of [steps.project, steps.story]) {
		for (const step of list) {
			const target = list.find((s) => s.id === step.onFail);
			if (!target || target === step) continue;
			const sizes = SIZES.filter((size) => appliesTo(step, size, true) && !appliesTo(target, size, true));
			const riskyOnly = SIZES.some((size) => appliesTo(step, size, false) && appliesTo(target, size, true) && !appliesTo(target, size, false));
			const where = `onFail "${target.id}" must run wherever ${step.id} runs`;
			if (sizes.length > 0) problems.push(`${step.id}: ${where}, but it doesn't run for size ${sizes.join(" and ")}`);
			if (riskyOnly) problems.push(`${step.id}: ${where}, but it runs only for risky stories`);
		}
	}

	// Rule 5: approval before code.
	const approvals = steps.project.filter((s) => s.kind === "approval");
	if (approvals.length !== 1) {
		problems.push(`${approvals.map((s) => s.id).join(", ") || "project"}: approval before code (rule 5): the project list needs exactly one approval step`);
	}
	const approval = approvals[0];
	if (approval) {
		if (approval.sizes && !(approval.sizes.includes("small") && approval.sizes.includes("epic"))) {
			problems.push(`${approval.id}: approval before code (rule 5): the approval step must run for sizes small and epic`);
		}
		const approvalAt = steps.project.indexOf(approval);
		steps.project.forEach((s, index) => {
			if (s.kind === "split" && index > approvalAt) problems.push(`${s.id}: approval before code (rule 5): the split step must come before the approval step`);
			if (s.kind === "issues" && index < approvalAt) problems.push(`${s.id}: approval before code (rule 5): the issues step must come after the approval step`);
			const target = steps.project.findIndex((t) => t.id === s.onFail);
			if (index > approvalAt && target >= 0 && target < approvalAt) {
				problems.push(`${s.id}: approval before code (rule 5): onFail "${s.onFail}" sits before the ${approval.id} step, so a failure after approval would reopen work the user approved`);
			}
		});
	}
	problems.push(...storyApprovalProblems(steps, approval?.id ?? "approval"));

	// A rounds limit only means something on a step whose counter some failure charges: a failed review, check or proof,
	// a write step's failed test run or uncommitted work, an invalid plan.
	const charges = (s: Step) => FAILING_KINDS.has(s.kind) || s.kind === "write" || s.kind === "plan";
	const charged = new Set(all.filter(charges).map((s) => counterFor(steps, s.id)));
	for (const s of all) {
		if (s.rounds !== undefined && !charged.has(s.id)) {
			problems.push(`${s.id}: rounds is set, but no failure counts against ${s.id}: set rounds on the step its failures go back to, or set afterFix "return"`);
		}
	}

	for (const kind of ONE_PER_WORKFLOW) {
		for (const extra of all.filter((s) => s.kind === kind).slice(1)) problems.push(`${extra.id}: only one ${kind} step is allowed`);
	}
	steps.project.forEach((s, index) => {
		if (s.kind === "curate" && index !== steps.project.length - 1) problems.push(`${s.id}: the curate step must be the last project step`);
	});
	return problems;
}

/**
 * Rule 5 for story steps. A small or epic story starts at its plan, so nothing is written before a plan exists to approve.
 * A small story runs its plan and that plan's reviews before approval; the step after them must not be a check, which
 * the extension would run at once, before approval.
 */
function storyApprovalProblems(steps: Steps, approval: string): string[] {
	const problems: string[] = [];
	const firstWrong = new Map<string, Set<string>>();
	for (const size of ["small", "epic"] as const) {
		const first = steps.story.find((s) => appliesTo(s, size, false));
		if (first && first.kind !== "plan") firstWrong.set(first.id, (firstWrong.get(first.id) ?? new Set()).add(size));
	}
	for (const [id, sizes] of firstWrong) {
		problems.push(`${id}: approval before code (rule 5): for size ${[...sizes].join(" and ")}, the first story step must be a plan step, the one the ${approval} step approves`);
	}
	const early = preApprovalSteps(steps, "small");
	if (early.length === 0) return problems;
	const after = steps.story.slice(steps.story.findIndex((s) => s.id === early.at(-1)) + 1);
	const checks = new Set<string>();
	for (const risky of [false, true]) {
		const next = after.find((s) => appliesTo(s, "small", risky));
		if (next?.kind === "check") checks.add(next.id);
	}
	for (const id of checks) {
		problems.push(`${id}: approval before code (rule 5): for size small, a check can't come right after the plan and its reviews, which run before the ${approval} step: the extension would run it before approval`);
	}
	return problems;
}

/** Every agent a step names must be a known role. */
export function agentProblems(steps: Steps, roles: ReadonlySet<string>): string[] {
	return [...steps.project, ...steps.story].flatMap((step) =>
		agentsOf(step)
			.filter((agent) => !roles.has(agent))
			.map((agent) => `${step.id}: agent ${agent} has no role file`),
	);
}
