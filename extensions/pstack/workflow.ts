import fs from "node:fs";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { DEFAULT_LIMITS } from "./guards.ts";
import { DEFAULT_STEPS, type Steps, workflowProblems } from "./steps.ts";

/** The rubber duck's stage: outside the epic, never gated by approval, no loop. */
export const DUCK_STAGE = "duck";

const Size = Type.Union([Type.Literal("tiny"), Type.Literal("small"), Type.Literal("epic")]);

const StepSchema = Type.Object({
	id: Type.String(),
	kind: Type.Union([
		Type.Literal("spec"),
		Type.Literal("review"),
		Type.Literal("split"),
		Type.Literal("approval"),
		Type.Literal("issues"),
		Type.Literal("curate"),
		Type.Literal("plan"),
		Type.Literal("write"),
		Type.Literal("check"),
		Type.Literal("proof"),
		Type.Literal("pr"),
	]),
	agent: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
	onFail: Type.Optional(Type.String()),
	rounds: Type.Optional(Type.Integer()),
	afterFix: Type.Optional(Type.Union([Type.Literal("walk"), Type.Literal("return")])),
	tested: Type.Optional(Type.Boolean()),
	rerunTests: Type.Optional(Type.Boolean()),
	sizes: Type.Optional(Type.Array(Size)),
	when: Type.Optional(Type.Literal("risky")),
	command: Type.Optional(Type.String()),
	purpose: Type.Optional(Type.Union([Type.Literal("tests"), Type.Literal("code"), Type.Literal("cleanup")])),
	sendBackTo: Type.Optional(Type.String()),
}, { additionalProperties: false });

/** A workflow.json file, once layered over the defaults. */
const WorkflowFileSchema = Type.Object({
	version: Type.Literal(2),
	project: Type.Array(StepSchema),
	story: Type.Array(StepSchema),
	maxParallelStories: Type.Integer({ minimum: 1 }),
	autoMode: Type.Boolean(),
	testCommand: Type.String(),
	sandboxes: Type.Record(Type.String(), Type.Array(Type.String())),
	lessonsPerBrief: Type.Integer({ minimum: 0 }),
	/** The most turns and US dollars one subagent may use before pstack stops it; 0 is no limit. */
	subagentLimits: Type.Object({ turns: Type.Integer({ minimum: 0 }), cost: Type.Number({ minimum: 0 }) }, { additionalProperties: false }),
	/** Extra tools the orchestrator may use besides its read-only set, such as read-only MCP tools. */
	orchestratorAllowTools: Type.Array(Type.String()),
	/** The orchestrator's provider to the rubber duck role from another model family. */
	rubberDuck: Type.Record(Type.String(), Type.String()),
	/** Refuse to start agents when they would run outside a container. */
	requireIsolation: Type.Boolean(),
	/** `image`: the base image the agent image is built on, for the project's own toolchain. */
	isolation: Type.Object({ image: Type.Optional(Type.String()) }, { additionalProperties: false }),
}, { additionalProperties: false });

type WorkflowFile = Static<typeof WorkflowFileSchema>;

/** The loaded workflow. */
export type WorkflowConfig = Omit<WorkflowFile, "project" | "story"> & { steps: Steps };

const DEFAULT_FILE: WorkflowFile = {
	version: 2,
	...DEFAULT_STEPS,
	maxParallelStories: 3,
	autoMode: false,
	testCommand: "detect",
	sandboxes: {},
	lessonsPerBrief: 10,
	subagentLimits: { ...DEFAULT_LIMITS },
	orchestratorAllowTools: [],
	rubberDuck: { anthropic: "rubber-duck-openai", openai: "rubber-duck-anthropic" },
	requireIsolation: false,
	isolation: {},
};

function toConfig(file: WorkflowFile): WorkflowConfig {
	const { project, story, ...settings } = structuredClone(file);
	const steps: Steps = { project, story };
	return { ...settings, steps };
}

export const DEFAULT_WORKFLOW: WorkflowConfig = toConfig(DEFAULT_FILE);

const OLD_KEYS = ["roles", "maxRounds", "trackIssues", "interrogateRisky", "curator"];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Objects merge key by key; anything else, the step lists included, is replaced whole. */
function deepMerge(base: unknown, over: unknown): unknown {
	if (!isPlainObject(base) || !isPlainObject(over)) return over;
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(over)) {
		out[key] = key in base ? deepMerge(base[key], value) : value;
	}
	return out;
}

/** Lays one file over `base` and checks the result's shape. */
function layer(base: WorkflowFile, json: string, source: string): WorkflowFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch (err) {
		throw new Error(`${source}: invalid JSON: ${(err as Error).message}`);
	}
	if (!isPlainObject(parsed)) throw new Error(`${source}: workflow config must be a JSON object`);
	if (OLD_KEYS.some((key) => key in parsed)) {
		throw new Error(`${source}: workflow.json uses the old format (roles, maxRounds and switches). Version 2 lists the steps instead: see the README's "Workflow file" section.`);
	}
	if ("version" in parsed && parsed.version !== 2) {
		throw new Error(`${source}: workflow version ${JSON.stringify(parsed.version)} is not supported: this pstack reads version 2`);
	}
	const merged = deepMerge(base, parsed);
	if (!Value.Check(WorkflowFileSchema, merged)) {
		const first = Value.Errors(WorkflowFileSchema, merged)[0];
		const extra = (first?.params as { additionalProperties?: string[] } | undefined)?.additionalProperties;
		const where = `${first?.instancePath || "/"}${extra ? ` (unknown key ${extra.join(", ")})` : ""}`;
		throw new Error(`${source}: invalid workflow config at ${where}: ${first?.message ?? "does not match schema"}`);
	}
	return merged;
}

/** `sources` are the files used, most specific first. */
function checked(file: WorkflowFile, sources: string[]): WorkflowConfig {
	const config = toConfig(file);
	const problems = workflowProblems(config.steps);
	if (problems.length > 0) throw new Error(`invalid workflow (${sources.join(", ") || "built-in default"}): ${problems.join("; ")}`);
	return config;
}

export function parseWorkflow(json: string, source: string): WorkflowConfig {
	return checked(layer(DEFAULT_FILE, json, source), [source]);
}

/** What pstack says when workflow.json does not parse, or fails its schema, while an epic is active. */
export const EPIC_PAUSED = "The active epic is paused until workflow.json loads: fix the file, and the epic goes on with the steps it started with.";

/**
 * Layers every workflow.json in `dirs` (most specific first) over the defaults, the last dir lowest.
 * With `stepRules: false` the step lists are not checked: an active epic runs its stored steps and takes only the other settings.
 */
export function loadWorkflow(dirs: string[], { stepRules = true }: { stepRules?: boolean } = {}): WorkflowConfig {
	const files = dirs.map((dir) => path.join(dir, "workflow.json")).filter((file) => fs.existsSync(file));
	const merged = files.reduceRight((base, file) => layer(base, fs.readFileSync(file, "utf8"), file), DEFAULT_FILE);
	return stepRules ? checked(merged, files) : toConfig(merged);
}
