// What the extension adds to a role's brief, and the texts it builds from epic state (status, PR summaries, curator diffs).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PSTACK_IN_IMAGE } from "./container.ts";
import { limitOf, storyTestCommand, type EpicState, type StoryState } from "./epic.ts";
import type { Role } from "./roles.ts";
import { pathUnder, type Sandbox } from "./sandbox.ts";
import { agentsOf, failTarget, findStep, type Step as WorkflowStep, type StepKind, type Steps } from "./steps.ts";
import { epicDir } from "./store.ts";
import type { WorkflowConfig } from "./workflow.ts";

/** The test command a repository's files imply, if any. */
export function detectTestCommand(dir: string, mainRoot?: string): string | undefined {
	// A container worktree (/work/...) is not on the host. Its markers are read from the main checkout instead, which
	// normally has the same package.json and lockfiles as the branch the story started from.
	if (mainRoot && /^\/work(\/|$)/.test(dir) && !existsSync(dir)) dir = mainRoot;
	const has = (file: string) => existsSync(join(dir, file));
	if (has("package.json")) {
		try {
			const script = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))?.scripts?.test;
			// `npm init` writes a test script that only fails.
			if (typeof script === "string" && script.trim() && !script.includes("no test specified")) return "npm test";
		} catch {
			// unreadable package.json: try the other markers
		}
	}
	if (has("pyproject.toml") || has("pytest.ini")) return "pytest";
	if (has("Cargo.toml")) return "cargo test";
	if (has("go.mod")) return "go test ./...";
	return undefined;
}

/** The configured command unless it is "detect", else the Test Writer's, else one detected in `dir` (in `mainRoot` for a container tree). */
export function resolveTestCommand(config: WorkflowConfig, story: StoryState, dir: string | undefined, mainRoot?: string): string | undefined {
	return storyTestCommand(story, config) ?? (dir ? detectTestCommand(dir, mainRoot) : undefined);
}

const asIs = (host: string): string => host;

/**
 * How briefs name a host path. In plain mode, as it is. In a container: the epic folder in the repo volume, pstack's own
 * files in the image (even when pstack is the checkout itself), the rest as the sandbox maps it (the mounts, other Pi
 * packages in the image); a path that maps to none (a worktree, already a sandbox path) as it is.
 */
export function briefPaths(sandbox: Sandbox, mainRoot: string, slug: string, pkgDir: string): (host: string) => string {
	if (sandbox.mode === "plain") return asIs;
	const epic = epicDir(mainRoot, slug);
	return (host) => {
		const mapped = pathUnder(epic, `/work/epics/${slug}`, host) ?? pathUnder(pkgDir, PSTACK_IN_IMAGE, host);
		if (mapped !== undefined) return mapped;
		try {
			return sandbox.toSandboxPath(host);
		} catch {
			return host;
		}
	};
}

/** The role's system prompt addition: its instructions, its skills and, for authors, its recent lessons. */
export function rolePrompt(role: Role, pkgDir: string, lessons: string, toPath: (host: string) => string = asIs): string {
	const parts = [role.instructions];
	if (role.skills.length > 0) {
		const paths = role.skills.map((name) => `- ${toPath(join(pkgDir, "skills", name, "SKILL.md"))}`);
		parts.push(["## Skills", "", "Read these skills before you start and follow them:", ...paths].join("\n"));
	}
	if (lessons) {
		parts.push(["## Lessons from earlier reviews", "", "Reviewers found these mistakes in this role's earlier work. Do not repeat them.", "", lessons].join("\n"));
	}
	return parts.join("\n\n");
}

/** The kind of step a failure at `step` sends work back to, for review steps. */
function reviewTargetKind(steps: Steps, step: WorkflowStep): StepKind | undefined {
	return step.kind === "review" ? findStep(steps, failTarget(steps, step.id))?.kind : undefined;
}

/** Writers get the test command, and so do reviews of a writer's work. */
const getsTestCommand = (steps: Steps, step: WorkflowStep): boolean => step.kind === "write" || reviewTargetKind(steps, step) === "write";

/** Plans name a proof method, so the plan, its reviews and the proof see the sandbox targets. */
const getsSandboxes = (steps: Steps, step: WorkflowStep): boolean =>
	step.kind === "plan" || step.kind === "proof" || reviewTargetKind(steps, step) === "plan";

export interface FactsInput {
	state: EpicState;
	config: WorkflowConfig;
	mainRoot: string;
	/** The id of the step the role runs: its facts come by the step's kind. */
	step: string;
	story: string | undefined;
	testCommand: string | undefined;
	/** Curator only: the lessons file and the role files in use. */
	lessonsPath: string;
	roleFiles: string[];
	userAgentsDir: string;
	/** How a host path reads to the role (briefPaths); as it is when absent. */
	toPath?: (host: string) => string;
}

const NO_CONTAINER_PROOFS =
	"Agents run in an isolated container: proofs that start a container (podman, docker, compose) and sandbox targets are not available. Plan those as none with the reason: needs a container engine, which isolated agents do not have.";

function sandboxLine(config: WorkflowConfig): string {
	const entries = Object.entries(config.sandboxes).map(([name, targets]) => `${name}: ${targets.join(", ")}`);
	return `Allowed sandbox targets (workflow.json): ${entries.length > 0 ? entries.join("; ") : "none configured"}.`;
}

/** How a review step's blockers are proven, as review.ts checks them: by rerunning a test command, or by a location and a change. */
function proofRule(step: WorkflowStep): string {
	if (step.rerunTests) {
		return "Proof rule: a blocker counts only when it is marked proven and names a test command (command, with an excerpt of its output if you quote one); the extension reruns the command, and the blocker stands when the output contains the excerpt or, with no excerpt, when the command fails. Any other blocker is recorded as a note.";
	}
	return "Proof rule: a blocker counts only when it is marked proven and names the file location and the change to make (location and change). Any other blocker is recorded as a note.";
}

/** Facts the extension appends to the orchestrator's brief: paths, the story, the worktree, the test command. */
export function extensionFacts(input: FactsInput): string {
	const { state, config, mainRoot, story: id } = input;
	const p = input.toPath ?? asIs;
	const step = findStep(state.steps, input.step);
	const dir = epicDir(mainRoot, state.slug);
	const lines = ["## From the pstack extension", "", `Epic: ${state.name} (${state.slug}), size ${state.size}.`];
	if (state.size === "epic") {
		const spec = p(join(dir, "spec.md"));
		lines.push(step?.kind === "spec" ? `Write the spec to ${spec}.` : `The spec: ${spec}`);
	}
	const s = id === undefined ? undefined : state.stories[id];
	if (id !== undefined && s) {
		lines.push(
			"",
			`Story ${id}: ${s.spec.title}`,
			"Acceptance criteria:",
			...(s.spec.acceptance.length > 0 ? s.spec.acceptance.map((c) => `- ${c}`) : ["- (none listed: use the brief)"]),
			`Depends on: ${s.spec.dependsOn.join(", ") || "nothing"}.`,
		);
		// The worktree is where the role runs already: a host path in plain mode, a sandbox path in a container.
		if (s.worktree) lines.push(`Worktree: ${s.worktree}, on branch ${s.branch}, based on ${s.base}. Work only there.`);
		if (state.size !== "tiny") {
			const plan = p(join(dir, "plans", `${id}.md`));
			lines.push(step?.kind === "plan" ? `Write the plan to ${plan}.` : `The plan: ${plan}`);
		}
		if (step && getsTestCommand(state.steps, step)) {
			lines.push(
				input.testCommand
					? `Test command: ${input.testCommand}. The extension runs it itself after each code and deslop round.`
					: "Test command: none known yet.",
			);
		}
		if (step?.kind === "proof") lines.push(`Proof folder: ${p(join(dir, "proof", id))}. Save every log, response and screenshot there.`);
		if (step && getsSandboxes(state.steps, step)) {
			lines.push(sandboxLine(config));
			if (state.isolation === "container") lines.push(NO_CONTAINER_PROOFS);
		}
	}
	if (step?.kind === "review") lines.push("", proofRule(step));
	if (step?.kind === "curate") {
		lines.push(
			"",
			`Lessons file: ${p(input.lessonsPath)}`,
			"Role files in use:",
			...input.roleFiles.map((file) => `- ${p(file)}`),
			`Accepted edits are written to the user copies in ${p(input.userAgentsDir)}.`,
			"For each edit, add `why`: one line on what the edit fixes.",
		);
	}
	return lines.join("\n");
}

function stepLine(step: WorkflowStep): string {
	const agents = agentsOf(step);
	const parts = [step.id, step.kind, agents.length > 0 ? agents.join(" and ") : "the extension"];
	if (step.onFail !== undefined) parts.push(`on fail: ${step.onFail}`);
	if (step.sizes !== undefined) parts.push(`sizes: ${step.sizes.join(", ")}`);
	if (step.when === "risky") parts.push("risky stories only");
	if (step.command !== undefined) parts.push(`runs: ${step.command}`);
	if (step.purpose !== undefined && step.purpose !== "code") parts.push(`purpose: ${step.purpose}`);
	if (step.tested === true) parts.push("tested");
	if (step.sendBackTo !== undefined) parts.push(`sends back to: ${step.sendBackTo}`);
	if (step.rerunTests === true) parts.push("reruns tests");
	return parts.join(" — ");
}

const SAFETY_RULES =
	"Safety rules, enforced in code whatever the file says: no step merges a PR; the user merges. " +
	"For epic work, no story step runs before the plan is approved. For small work, only the plan step and the reviews right after it run before approval. " +
	"For small and epic work, a story runs a plan step and then a proof step before its PR. " +
	"Cleanup runs only after the proof. " +
	"No harness gets built unless the accepted plan makes the case for it. " +
	"No step's agent gets the user's GitHub credentials: the issue writer drafts the issues, and the extension creates them. " +
	"Every decision you put to the user goes through a rubber duck first. " +
	"The workflow file is never an agent's to change: the extension refuses a curator edit to it.";

/** The orchestrator's view of the loaded workflow: every step in order, then the safety rules. */
export function workflowBrief(steps: Steps): string {
	const list = (items: WorkflowStep[]) => (items.length > 0 ? items.map(stepLine) : ["(none)"]);
	return [
		"## This repository's workflow",
		"",
		`These are the workflow's steps, in order. The extension refuses a step out of order. Follow them. Never add, skip or reorder a step. A step with sizes runs only for those sizes. Each line reads: id — kind — agents ("the extension" when it runs the step itself) — then any of on fail, sizes, risky stories only, the command a check runs, a write step's purpose when it is not code, tested when the extension runs the tests after it, the review a code writer sends a wrong test back to, and reruns tests when a review's blockers are proven by a test command the extension reruns.`,
		"",
		"Project steps, once per epic:",
		...list(steps.project),
		"",
		"Story steps, for each story:",
		...list(steps.story),
		"",
		SAFETY_RULES,
	].join("\n");
}

/** The PR body's review section. */
export function reviewSummary(s: StoryState): string {
	const lines: string[] = [];
	if (s.stage === "stuck" && s.stuckReason) lines.push(`Stuck: ${s.stuckReason}`, "");
	const failed = Object.entries(s.rounds).filter(([, n]) => (n ?? 0) > 0).map(([loop, n]) => `${loop} ${n}`);
	lines.push(failed.length > 0 ? `Failing review rounds: ${failed.join(", ")}.` : "No review round failed.");
	if (s.risky) lines.push("Flagged risky: interrogated by every interrogator role.");
	return lines.join("\n");
}

/** The PR body's runtime proof section, after the method line: each step's command and whether the proof passed. Output stays in `folder`, never in the PR. */
export function proofSummary(s: StoryState, folder: string): string {
	if (!s.plan) return "No runtime proof: this change has no plan.";
	if (s.plan.proofMethod === "none") return "No runtime proof ran (method none).";
	if (!s.proof) return "The runtime proof has not passed yet.";
	const result = s.proof.ok ? "pass" : "fail";
	const steps = s.proof.steps.map((step) => `- \`${step.command}\`: ${result}`);
	return [s.proof.behavior, "", `Proof (${s.proof.method}): ${result}.`, ...steps, "", `Output and artifacts: ${folder} (on the machine that ran pstack).`].join("\n");
}

/** A line diff of two texts: unchanged lines start with two spaces, removed with "- ", added with "+ ". */
export function lineDiff(before: string, after: string): string {
	const a = before.replace(/\r\n/g, "\n").split("\n");
	const b = after.replace(/\r\n/g, "\n").split("\n");
	const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
	}
	const out: string[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			out.push(`  ${a[i++]}`);
			j++;
		} else if (j < b.length && (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
			out.push(`+ ${b[j++]}`);
		} else {
			out.push(`- ${a[i++]}`);
		}
	}
	return out.join("\n");
}

/** The epic tool's status: the epic, each story's stage, rounds, branch and PR, then what can start next. */
export function epicStatus(state: EpicState, config: WorkflowConfig, folder: string, auto: boolean, next: string, mainRoot?: string): string {
	const rounds = (track: EpicState | StoryState) =>
		Object.entries(track.rounds)
			.filter(([, n]) => (n ?? 0) > 0)
			.map(([counter, n]) => `${counter} ${n}/${limitOf(state, track, counter)}`)
			.join(", ");
	const lines = [
		`Epic "${state.name}", slug ${state.slug}, size ${state.size}, phase ${state.phase}, ${state.approved ? "approved" : "not approved"}, auto mode ${auto ? "on" : "off"}.`,
		`Folder: ${folder} (spec.md, plans/<story>.md, proof/<story>/).`,
	];
	if (state.epicIssue !== undefined) lines.push(`Epic issue: #${state.epicIssue}.`);
	const epicRounds = rounds(state);
	if (epicRounds) lines.push(`Spec loop rounds: ${epicRounds}.`);
	if (state.running.length > 0) lines.push(`Running: ${state.running.join(", ")}.`);
	if (state.order.length > 0) lines.push("Stories:");
	for (const id of state.order) {
		const s = state.stories[id];
		const parts = [`- ${id} "${s.spec.title}"`, `wave ${s.wave}`, `stage ${s.stage}${s.fixFor ? ` (fix for ${s.fixFor})` : ""}`];
		if (s.spec.dependsOn.length > 0) parts.push(`depends on ${s.spec.dependsOn.join(", ")}`);
		const r = rounds(s);
		if (r) parts.push(`rounds ${r}`);
		if (s.running.length > 0) parts.push(`running ${s.running.join(", ")}`);
		if (s.risky) parts.push("risky");
		const command = resolveTestCommand(config, s, s.worktree, mainRoot);
		if (command) parts.push(`tests: ${command}`);
		if (s.branch) parts.push(`branch ${s.branch} (base ${s.base}) at ${s.worktree}`);
		if (s.issue !== undefined) parts.push(`issue #${s.issue}`);
		if (s.prUrl) parts.push(`PR ${s.prUrl}${s.draft ? " (draft)" : ""}`);
		if (s.stuckReason && s.stage === "stuck") parts.push(`stuck: ${s.stuckReason}`);
		lines.push(parts.join(" · "));
	}
	lines.push(next);
	return lines.join("\n");
}
