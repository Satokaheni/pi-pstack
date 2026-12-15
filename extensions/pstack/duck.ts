// The rubber duck: before the main session asks the user a decision, a role from the other model family questions it.
// ask_user is refused without a finished duck run that started after the previous question, and the user sees its verdict.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { rolePrompt } from "./briefs.ts";
import type { PiLink } from "./core.ts";
import { resolveRoleModel, shortModel, type ModelContext } from "./models.ts";
import { DuckResultSchema, type DuckResult } from "./results.ts";
import { configDirs, loadRoles, type Role } from "./roles.ts";
import type { SubagentManager, SubagentRun } from "./runner.ts";
import { savesRuns } from "./runs.ts";
import type { Sandbox } from "./sandbox.ts";
import { mainCheckoutRoot } from "./store.ts";
import { DUCK_STAGE, loadWorkflow, type WorkflowConfig } from "./workflow.ts";

/** The role the orchestrator spawns; the extension resolves it to the duck for the session's provider. */
export const DUCK_ROLE = "rubber-duck";

const HOW =
	'Spawn task with role "rubber-duck", giving it the decision, the options, your recommendation and the facts behind it. When it finishes, call ask_user with duck_run set to its id and a recommendation for each question.';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const providerOf = (model: string): string => model.split("/")[0];
const isPinned = (): boolean => Boolean(process.env.PSTACK_SUBAGENT_MODEL?.trim());
/** Trims a phrase and ends it with one period. */
const sentence = (text: string): string => `${text.trim().replace(/[.\s]+$/, "")}.`;
const list = (items: string[]): string => items.map((item) => item.trim().replace(/[.\s]+$/, "")).filter(Boolean).join("; ");

/** The duck role for an orchestrator on `orchestratorProvider`, or why there is none. A pinned test model skips the family check. */
export function duckRoleFor(config: WorkflowConfig, orchestratorProvider: string, roles: Map<string, Role>, pinned = isPinned()): { role: Role } | { error: string } {
	const name = config.rubberDuck[orchestratorProvider];
	if (!name) {
		return { error: `workflow.json rubberDuck names no rubber duck for a ${orchestratorProvider} orchestrator. Add "${orchestratorProvider}": "<role>" to rubberDuck, naming a role on another provider's model.` };
	}
	const role = roles.get(name);
	if (!role) return { error: `workflow.json rubberDuck maps ${orchestratorProvider} to role ${name}, but no role file defines it. Add agents/${name}.md or change rubberDuck.` };
	if (!pinned && providerOf(role.model) === orchestratorProvider) {
		return {
			error: `The rubber duck must come from another model family, but ${name} runs on ${role.model}, the same provider as this ${orchestratorProvider} orchestrator. Point rubberDuck.${orchestratorProvider} in workflow.json at a role on another provider, or change model: in ${role.source}.`,
		};
	}
	return { role };
}

const VERDICTS: Record<DuckResult["verdict"], string> = { agree: "agrees", disagree: "disagrees", unsure: "unsure" };

/** The line the user sees under each question, e.g. `Second opinion (gpt-6-sol): disagrees. It would pick: B. Concerns: ...`. */
export function formatSecondOpinion(model: string, duck: DuckResult, pinned = false): string {
	const parts = [`Second opinion (${model.split("/").at(-1)})${pinned ? " (same family: model pinned)" : ""}: ${VERDICTS[duck.verdict]}.`];
	if (duck.alternative?.trim()) parts.push(`It would pick: ${sentence(duck.alternative)}`);
	if (list(duck.concerns)) parts.push(`Concerns: ${list(duck.concerns)}.`);
	if (list(duck.missedOptions)) parts.push(`Missed options: ${list(duck.missedOptions)}.`);
	return parts.join(" ");
}

export interface DuckTaskParams {
	description: string;
	prompt: string;
	story?: string;
	model?: string;
	readonly?: boolean;
	subagent_type?: string;
	worktree?: boolean;
	base_branch?: string;
	cwd?: string;
	run_in_background?: boolean;
}

export interface AskQuestion {
	question: string;
	recommendation: string;
	options?: string[];
	allow_multiple?: boolean;
}

export interface AskParams {
	questions: AskQuestion[];
	duck_run?: string;
}

/** The plan approval question's options, exactly and in this order. Only this question can approve a plan. */
export const PLAN_OPTIONS = ["Approve", "Change", "Re-plan"] as const;

export const isPlanQuestion = (q: AskQuestion): boolean =>
	!q.allow_multiple && q.options?.length === PLAN_OPTIONS.length && PLAN_OPTIONS.every((option, i) => q.options?.[i] === option);

/** The curator question's options, exactly and in this order: Apply writes a held curator edit. */
export const CURATOR_OPTIONS = ["Apply", "Skip"] as const;

/** The role of a curator question ("Apply the curator's edit to <role>?" with options Apply, Skip), or undefined. */
export function curatorQuestionRole(q: AskQuestion): string | undefined {
	if (q.allow_multiple || q.options?.length !== CURATOR_OPTIONS.length || !CURATOR_OPTIONS.every((option, i) => q.options?.[i] === option)) return undefined;
	return /curator's edit to ([A-Za-z0-9][A-Za-z0-9_-]*)/.exec(q.question)?.[1];
}

/** What the extension adds to a question, and does with its answer. */
export interface AskHooks {
	/** An extra line for the question's title. */
	note?: (question: AskQuestion) => string | undefined;
	/** Lines for the result, for an answer the extension acts on. */
	onAnswer?: (question: AskQuestion, answer: string) => string[];
}

interface DuckRun {
	/** Counts duck spawns, so "started after the previous ask" needs no clock. */
	seq: number;
	model: string;
	/** PSTACK_SUBAGENT_MODEL was set at spawn, so the family check does not apply. */
	pinned: boolean;
	finished: boolean;
	/** It backed an ask_user already. */
	used: boolean;
	result?: DuckResult;
}

export interface DuckDeps {
	manager: SubagentManager;
	link: PiLink;
	report: (run: SubagentRun) => string;
	pkgDir: string;
	home: string;
	/** Where the duck's Pi runs: the session's sandbox when it starts, or why requireIsolation refuses it. */
	sandbox: () => Promise<Sandbox | string>;
	/** The active epic's slug, if any, for the duck's run record. */
	epic?: () => string | undefined;
}

/** The duck runs and the last ask of the main session. It lives on the shared core, so both survive a session replacement. */
export class Ducks {
	private seq = 0;
	/** The duck count when the last ask_user claimed its duck: a duck counts only if it started after that. */
	private askedAt = 0;
	private readonly runs = new Map<string, DuckRun>();

	constructor(private readonly deps: DuckDeps) {}

	/** Starts the rubber duck for the session's provider: read-only, in the main checkout, outside any epic. */
	async spawn(params: DuckTaskParams, signal: AbortSignal | undefined, ctx: ExtensionContext & ModelContext): Promise<string> {
		const given = (["story", "model", "readonly", "subagent_type", "worktree", "base_branch", "cwd"] as const).filter((key) => params[key] !== undefined);
		if (given.length > 0) {
			return `The rubber duck takes no ${given.join(", ")}: workflow.json rubberDuck picks its role, the role file its model, and it runs read-only in the main checkout. Call task again without them.`;
		}
		const provider = ctx.model?.provider;
		if (!provider) return "pstack cannot tell this session's model provider, so it cannot pick a rubber duck from the other family. Select a model with /model, then spawn the rubber duck again.";
		const root = mainCheckoutRoot(ctx.cwd);
		const dirs = configDirs(root, this.deps.home, this.deps.pkgDir);
		let picked: ReturnType<typeof duckRoleFor>;
		try {
			picked = duckRoleFor(loadWorkflow(dirs), provider, loadRoles(dirs));
		} catch (error) {
			return `pstack configuration error: ${errorText(error)}`;
		}
		if ("error" in picked) return picked.error;
		const { role } = picked;
		let choice: ReturnType<typeof resolveRoleModel>;
		try {
			choice = resolveRoleModel(role, ctx);
		} catch (error) {
			return errorText(error);
		}

		const sandbox = await this.deps.sandbox();
		if (typeof sandbox === "string") return sandbox;
		// A container passes in only an API key: an OAuth-only provider is refused, never run on the host instead.
		const keyless = sandbox.keyProblem?.(choice.model);
		if (keyless) return keyless;
		const { manager, link, report } = this.deps;
		const id = manager.reserveId();
		let sessionFile: string | undefined;
		try {
			sessionFile = root && savesRuns() ? sandbox.sessionFile(root, id) : undefined;
		} catch (error) {
			return `Could not place the rubber duck's session: ${errorText(error)}`;
		}
		const model = choice.model ?? role.model;
		const background = (params.run_in_background ?? true) && ctx.hasUI;
		const run = manager.start(id, {
			label: params.description,
			agent: role.name,
			prompt: params.prompt,
			cwd: root ?? ctx.cwd,
			model: choice.model,
			thinking: choice.thinking,
			modelNote: choice.note,
			readonly: true,
			background,
			agentPrompt: rolePrompt(role, this.deps.pkgDir, ""),
			agentSource: this.roleSource(id, role.name, dirs),
			depth: 0,
			// It runs in the main checkout: as a read-only helper, its bash cannot write either.
			env: { PSTACK_ROLE: role.name, PSTACK_STAGE: DUCK_STAGE, PSTACK_STORY: "", PSTACK_READONLY_HELPER: "1" },
			role: role.name,
			stage: DUCK_STAGE,
			sandbox,
			sessionFile,
			record: { kind: "duck", epic: this.deps.epic?.() },
		});
		const pinned = isPinned();
		this.runs.set(id, { seq: ++this.seq, model, pinned, finished: false, used: false });
		const done = run.done.then((finished) => {
			this.finished(finished);
			return `${report(finished)}\n\n## pstack\n${this.outcome(id, provider)}`;
		});
		if (background) {
			void done.then((content) =>
				link.call("a rubber duck report", (pi) =>
					pi.sendMessage({ customType: "pstack-subagent", content, display: true, details: { id } }, { triggerTurn: true, deliverAs: "followUp" }),
				),
			);
			const family = pinned
				? `pinned by PSTACK_SUBAGENT_MODEL, so it may share your ${provider} model's family`
				: `another family than your ${provider} model`;
			return `Started rubber duck ${id} as ${role.name} on ${shortModel(model, choice.thinking)}, ${family}. Its second opinion arrives as a message when it finishes; then call ask_user with duck_run "${id}".`;
		}
		const onAbort = () => manager.stop(id);
		signal?.addEventListener("abort", onAbort, { once: true });
		const text = await done;
		signal?.removeEventListener("abort", onAbort);
		return text;
	}

	/**
	 * The duck's prompt as its role file says now, for a refresh. A file gone or malformed keeps the run's prompt
	 * (undefined), with a warning in the log.
	 */
	private roleSource(id: string, name: string, dirs: string[]): () => string | undefined {
		return () => {
			try {
				const role = loadRoles(dirs).get(name);
				if (!role) throw new Error(`no role file defines ${name}`);
				return rolePrompt(role, this.deps.pkgDir, "");
			} catch (error) {
				this.deps.link.log(`pstack: rubber duck ${id} keeps its ${name} prompt; its role file could not be read again: ${errorText(error)}`);
				return undefined;
			}
		};
	}

	private finished(run: SubagentRun): void {
		const duck = this.runs.get(run.id);
		if (!duck) return;
		duck.finished = true;
		if (run.status !== "stopped" && Value.Check(DuckResultSchema, run.result)) duck.result = run.result;
	}

	/** What the orchestrator reads when a duck ends. */
	private outcome(id: string, provider: string): string {
		const duck = this.runs.get(id);
		if (!duck?.result) return `Rubber duck ${id} gave no valid submit_result, so it cannot back an ask_user. Spawn it again.`;
		return `${formatSecondOpinion(duck.model, duck.result, duck.pinned && providerOf(duck.model) === provider)}\nThe user sees this second opinion under each question. Call ask_user with duck_run "${id}" and your recommendation for each question.`;
	}

	/** The finished duck behind an ask, or why it cannot back one. `provider` is the session's provider now, when known. */
	private backing(id: string | undefined, provider: string | undefined): { duck: DuckRun & { result: DuckResult } } | { error: string } {
		if (!id?.trim()) return { error: `ask_user refused: every question to the user needs a rubber duck's second opinion first. ${HOW}` };
		const duck = this.runs.get(id.trim());
		if (!duck) return { error: `ask_user refused: ${id} is not a rubber duck run of this session. ${HOW}` };
		if (!duck.finished) return { error: `ask_user refused: rubber duck ${id} is still running. Wait for its report, then call ask_user again with duck_run "${id}".` };
		if (!duck.result) return { error: `ask_user refused: rubber duck ${id} ended without a valid submit_result. ${HOW}` };
		if (duck.used) return { error: `ask_user refused: rubber duck ${id} already backed an ask_user. One duck backs one ask. ${HOW}` };
		if (duck.seq <= this.askedAt) return { error: `ask_user refused: rubber duck ${id} started before the previous ask_user, so it did not review this decision. ${HOW}` };
		const newer = [...this.runs.entries()].filter(([, other]) => other.seq > duck.seq && other.finished && other.result && !other.used).at(-1);
		if (newer) return { error: `ask_user refused: rubber duck ${newer[0]} is newer than ${id} and supersedes it. Call ask_user with duck_run "${newer[0]}".` };
		if (provider && !duck.pinned && providerOf(duck.model) === provider) {
			return { error: `ask_user refused: this session now runs on ${provider}, the same family as rubber duck ${id} (${duck.model}). Spawn the rubber duck again, so it comes from the other family.` };
		}
		return { duck: { ...duck, result: duck.result } };
	}

	/**
	 * Asks the user, each question with its recommendation and the duck's second opinion. Without a UI it returns the questions
	 * for a plain-text reply. `provider` is the session's provider now, when known.
	 */
	async ask(params: AskParams, ui: ExtensionContext["ui"] | undefined, provider: string | undefined, hooks: AskHooks = {}): Promise<string> {
		if (params.questions.length === 0) return "ask_user needs at least one question.";
		const backing = this.backing(params.duck_run, provider);
		if ("error" in backing) return backing.error;
		const bare = params.questions.find((q) => !q.recommendation?.trim());
		if (bare) {
			return `ask_user refused: the question "${bare.question}" has no recommendation. Give each question the answer you recommend and why, then call ask_user again with the same duck_run.`;
		}
		// Claimed before the first await: another ask cannot use this duck, and only a duck spawned from now on backs the next ask.
		const { duck } = backing;
		const claimed = this.runs.get(params.duck_run?.trim() ?? "");
		if (claimed) claimed.used = true;
		this.askedAt = this.seq;
		const opinion = formatSecondOpinion(duck.model, duck.result, duck.pinned && providerOf(duck.model) === provider);
		const shown = (q: AskQuestion) => [q.question, `Recommended: ${q.recommendation.trim()}`, opinion, hooks.note?.(q)].filter(Boolean).join("\n");
		if (!ui) {
			const questions = params.questions.map((q) => (q.options?.length ? `${shown(q)}\nOptions: ${q.options.join(" / ")}` : shown(q)));
			return ["No interactive UI in this mode. Ask these questions in plain text in your reply, each with its recommendation and the second opinion as written here:", ...questions].join("\n\n");
		}
		const answers: string[] = [];
		const extra: string[] = [];
		for (const q of params.questions) {
			const { options, allow_multiple } = q;
			let answer: string | undefined;
			if (!options?.length) {
				answer = await ui.input(shown(q));
			} else if (allow_multiple) {
				const picked: string[] = [];
				while (true) {
					const left = options.filter((option) => !picked.includes(option));
					const choice = await ui.select(`${shown(q)}\n(picked: ${picked.join(", ") || "none"})`, ["Done", ...left]);
					if (!choice || choice === "Done") break;
					picked.push(choice);
				}
				answer = picked.join(", ");
			} else {
				answer = await ui.select(shown(q), [...options, "Other (type an answer)"]);
				if (answer === "Other (type an answer)") answer = await ui.input(shown(q));
			}
			answers.push(`Q: ${q.question}\nA: ${answer?.trim() || "(no answer)"}`);
			if (answer?.trim() && hooks.onAnswer) extra.push(...hooks.onAnswer(q, answer.trim()));
		}
		return [...answers, ...extra].join("\n\n");
	}
}
