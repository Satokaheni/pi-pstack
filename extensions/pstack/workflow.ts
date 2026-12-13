import fs from "node:fs";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type StageKey =
	| "spec"
	| "spec-review"
	| "split"
	| "issues"
	| "impl"
	| "impl-review"
	| "tests"
	| "tests-review"
	| "code"
	| "code-review"
	| "proof"
	| "deslop"
	| "thermo"
	| "interrogate"
	| "curator";

/** The rubber duck's stage: outside the epic, never gated by approval, no loop. */
export const DUCK_STAGE = "duck";

/** Every stage a role subagent can submit a result for: the epic's stages and the rubber duck. */
export type ResultStage = StageKey | typeof DUCK_STAGE;

export type Loop = "spec" | "impl" | "tests" | "code" | "proof" | "thermo" | "interrogate";

const Rounds = Type.Integer({ minimum: 1 });

const WorkflowSchema = Type.Object({
	roles: Type.Object({
		spec: Type.String(),
		"spec-review": Type.String(),
		split: Type.String(),
		issues: Type.String(),
		impl: Type.String(),
		"impl-review": Type.String(),
		tests: Type.String(),
		"tests-review": Type.String(),
		code: Type.String(),
		"code-review": Type.String(),
		proof: Type.String(),
		deslop: Type.String(),
		thermo: Type.String(),
		interrogate: Type.Array(Type.String()),
		curator: Type.String(),
	}, { additionalProperties: false }),
	maxRounds: Type.Object({
		spec: Rounds,
		impl: Rounds,
		tests: Rounds,
		code: Rounds,
		proof: Rounds,
		thermo: Rounds,
		interrogate: Rounds,
	}, { additionalProperties: false }),
	maxParallelStories: Type.Integer({ minimum: 1 }),
	autoMode: Type.Boolean(),
	testCommand: Type.String(),
	sandboxes: Type.Record(Type.String(), Type.Array(Type.String())),
	trackIssues: Type.Boolean(),
	interrogateRisky: Type.Boolean(),
	curator: Type.Boolean(),
	lessonsPerBrief: Type.Integer({ minimum: 0 }),
	/** Extra tools the orchestrator may use besides its read-only set, such as read-only MCP tools. */
	orchestratorAllowTools: Type.Array(Type.String()),
	/** The orchestrator's provider to the rubber duck role from another model family. */
	rubberDuck: Type.Record(Type.String(), Type.String()),
}, { additionalProperties: false });

export type WorkflowConfig = Static<typeof WorkflowSchema>;

export const DEFAULT_WORKFLOW: WorkflowConfig = {
	roles: {
		spec: "spec-planner",
		"spec-review": "spec-reviewer",
		split: "story-splitter",
		issues: "issue-writer",
		impl: "impl-planner",
		"impl-review": "impl-reviewer",
		tests: "test-writer",
		"tests-review": "test-reviewer",
		code: "code-writer",
		"code-review": "code-reviewer",
		proof: "runtime-prover",
		deslop: "deslopper",
		thermo: "thermonuclear-reviewer",
		interrogate: ["interrogator-a", "interrogator-b"],
		curator: "curator",
	},
	maxRounds: { spec: 3, impl: 3, tests: 3, code: 3, proof: 3, thermo: 3, interrogate: 2 },
	maxParallelStories: 3,
	autoMode: false,
	testCommand: "detect",
	sandboxes: {},
	trackIssues: true,
	interrogateRisky: true,
	curator: true,
	lessonsPerBrief: 10,
	orchestratorAllowTools: [],
	rubberDuck: { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic" },
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function deepMerge(base: unknown, over: unknown): unknown {
	if (!isPlainObject(base) || !isPlainObject(over)) return over;
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(over)) {
		out[key] = key in base ? deepMerge(base[key], value) : value;
	}
	return out;
}

export function parseWorkflow(json: string, source: string): WorkflowConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch (err) {
		throw new Error(`${source}: invalid JSON: ${(err as Error).message}`);
	}
	if (!isPlainObject(parsed)) throw new Error(`${source}: workflow config must be a JSON object`);
	const merged = deepMerge(DEFAULT_WORKFLOW, parsed);
	if (!Value.Check(WorkflowSchema, merged)) {
		const first = Value.Errors(WorkflowSchema, merged)[0];
		const extra = (first?.params as { additionalProperties?: string[] } | undefined)?.additionalProperties;
		const where = `${first?.instancePath || "/"}${extra ? ` (unknown key ${extra.join(", ")})` : ""}`;
		throw new Error(`${source}: invalid workflow config at ${where}: ${first?.message ?? "does not match schema"}`);
	}
	return merged;
}

export function loadWorkflow(dirs: string[]): WorkflowConfig {
	for (const dir of dirs) {
		const file = path.join(dir, "workflow.json");
		if (fs.existsSync(file)) return parseWorkflow(fs.readFileSync(file, "utf8"), file);
	}
	return structuredClone(DEFAULT_WORKFLOW);
}
