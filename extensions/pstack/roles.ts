import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, type FrontmatterValue } from "./frontmatter.ts";
import { EFFORTS, type Effort } from "./models.ts";

export type RoleKind = "author" | "reviewer" | "worker";

const KINDS: readonly RoleKind[] = ["author", "reviewer", "worker"];

export interface Role {
	name: string;
	description: string;
	model: string;
	thinking?: Effort;
	readonly: boolean;
	kind: RoleKind;
	skills: string[];
	instructions: string;
	source: string;
}

export class RoleError extends Error {
	constructor(source: string, message: string) {
		super(`${source}: ${message}`);
		this.name = "RoleError";
	}
}

const asString = (value: FrontmatterValue | undefined): string | undefined =>
	typeof value === "string" && value !== "" ? value : undefined;

export function parseRole(text: string, source: string): Role | undefined {
	const { data, body } = parseFrontmatter(text);
	if (data.kind === undefined) return undefined;

	const name = asString(data.name);
	if (!name) throw new RoleError(source, "missing name");
	const model = asString(data.model);
	if (!model) throw new RoleError(source, "missing model");
	if (!model.includes("/")) throw new RoleError(source, `model "${model}" must be provider/model`);

	const kind = KINDS.find((k) => k === data.kind);
	if (!kind) throw new RoleError(source, `unknown kind "${String(data.kind)}"`);

	let thinking: Effort | undefined;
	if (data.thinking !== undefined) {
		thinking = EFFORTS.find((e) => e === data.thinking);
		if (!thinking) throw new RoleError(source, `unknown thinking "${String(data.thinking)}"`);
	}

	const readonly = data.readonly ?? false;
	if (typeof readonly !== "boolean") {
		throw new RoleError(source, `readonly must be true or false, got "${String(data.readonly)}"`);
	}
	const skills = data.skills ?? [];
	if (!Array.isArray(skills)) {
		throw new RoleError(source, `skills must be a list like [a, b], got "${String(data.skills)}"`);
	}

	return {
		name,
		description: asString(data.description) ?? "",
		model,
		thinking,
		readonly,
		kind,
		skills,
		instructions: body.trim(),
		source,
	};
}

export function configDirs(repoRoot: string | undefined, home: string, pkgDir: string): string[] {
	const dirs = [path.join(home, ".pi", "agent", "pstack"), pkgDir];
	return repoRoot ? [path.join(repoRoot, ".pi", "pstack"), ...dirs] : dirs;
}

export function loadRoles(dirs: string[]): Map<string, Role> {
	const roles = new Map<string, Role>();
	for (const dir of dirs) {
		const agentsDir = path.join(dir, "agents");
		if (!fs.existsSync(agentsDir)) continue;
		for (const file of fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md")).sort()) {
			const source = path.join(agentsDir, file);
			const role = parseRole(fs.readFileSync(source, "utf8"), source);
			if (role && !roles.has(role.name)) roles.set(role.name, role);
		}
	}
	return roles;
}
