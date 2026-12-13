import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Role } from "./roles.ts";

export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ModelChoice {
	model?: string;
	thinking?: Effort;
	note?: string;
}

/** The parts of the extension context that model resolution reads. */
export type ModelContext = Pick<ExtensionContext, "model" | "thinkingLevel" | "modelRegistry">;

const isEffort = (value: string | undefined): value is Effort => EFFORTS.includes(value as Effort);

function versionParts(id: string): number[] {
	return (id.match(/\d+/g) ?? []).map(Number);
}

function compareVersions(a: string, b: string): number {
	const left = versionParts(a);
	const right = versionParts(b);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * Accepts every spelling pstack uses for a model: a Cursor slug such as
 * `claude-opus-5-5-xhigh-fast`, a role value such as `opus high`, Pi's own
 * `opus:high`, a full `provider/id`, or `inherit-parent` / `auto`.
 * PSTACK_SUBAGENT_MODEL, when set, replaces whatever the parent asked for.
 */
export function resolveModel(spec: string | undefined, ctx: ModelContext): ModelChoice {
	spec = process.env.PSTACK_SUBAGENT_MODEL?.trim() || spec;
	const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const parentThinking = isEffort(ctx.thinkingLevel) ? ctx.thinkingLevel : undefined;
	const raw = spec?.trim().toLowerCase();
	if (!raw || raw === "inherit-parent" || raw === "auto") {
		return { model: parentModel, thinking: parentThinking };
	}

	let name = raw.replace(/-fast$/, "");
	let thinking: Effort | undefined;
	const words = name.split(/[\s:]+/).filter(Boolean);
	const lastWord = words.at(-1);
	if (words.length > 1 && isEffort(lastWord)) {
		thinking = lastWord;
		name = words.slice(0, -1).join(" ");
	} else {
		const suffix = name.match(/^(.*)-(off|minimal|low|medium|high|xhigh|max)$/);
		if (suffix && isEffort(suffix[2])) {
			name = suffix[1];
			thinking = suffix[2];
		}
	}

	const available = ctx.modelRegistry.getAvailable().map((model) => ({
		ref: `${model.provider}/${model.id}`,
		id: model.id.toLowerCase(),
	}));
	const exact = available.find((model) => model.id === name || model.ref.toLowerCase() === name);
	if (exact) return { model: exact.ref, thinking };

	const family = available
		.filter((model) => model.id.startsWith(`claude-${name}-`) || model.id === `claude-${name}`)
		.filter((model) => !/-\d{8}$/.test(model.id))
		.sort((a, b) => compareVersions(b.id, a.id));
	if (family.length > 0) return { model: family[0].ref, thinking };

	return {
		model: parentModel,
		thinking: thinking ?? parentThinking,
		note: `Model "${spec}" is not available in Pi, so the subagent runs on the parent model ${parentModel ?? "(default)"}.`,
	};
}

/**
 * A role's model, with no fallback: the exact `provider/id` from the role file, run with the role's thinking.
 * PSTACK_SUBAGENT_MODEL, when set, replaces the model; the role keeps its thinking unless the pin names one.
 * A pinned model Pi cannot run fails as loudly as a missing role model.
 */
export function resolveRoleModel(role: Role, ctx: ModelContext): ModelChoice {
	const pin = process.env.PSTACK_SUBAGENT_MODEL?.trim();
	if (pin) {
		const pinned = resolveModel(pin, ctx);
		if (pinned.note || !pinned.model) throw new Error(`PSTACK_SUBAGENT_MODEL pins ${pin}, which Pi cannot run, so role ${role.name} cannot start. Fix the pin or unset it.`);
		return { model: pinned.model, thinking: pinned.thinking ?? role.thinking };
	}
	const found = ctx.modelRegistry.getAvailable().some((model) => `${model.provider}/${model.id}` === role.model);
	if (!found) {
		throw new Error(`Role ${role.name} needs model ${role.model}, which Pi cannot run. Add the provider or change the role file ${role.source}.`);
	}
	return { model: role.model, thinking: role.thinking };
}

export function shortModel(model: string | undefined, thinking: string | undefined): string {
	if (!model) return "";
	const id = model.split("/").at(-1)?.replace(/^claude-/, "") ?? model;
	return thinking ? `${id}:${thinking}` : id;
}
