import type { Finding, ReviewResult } from "./results.ts";
import type { StageKey } from "./workflow.ts";

export type Rerun = (command: string, cwd: string) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

export const RERUN_STAGES: ReadonlySet<StageKey> = new Set<StageKey>(["tests-review", "code-review", "interrogate"]);

export interface NormalizedReview {
	verdict: "pass" | "fail";
	blockers: Finding[];
	notes: Finding[];
	downgraded: string[];
}

async function isProven(finding: Finding, stage: StageKey, cwd: string, rerun: Rerun): Promise<boolean> {
	if (!finding.proven) return false;
	if (RERUN_STAGES.has(stage)) {
		const command = finding.command?.trim();
		if (!command) return false;
		const run = await rerun(command, cwd);
		if (run.timedOut) return false;
		return run.code !== 0 || (!!finding.excerpt && run.output.includes(finding.excerpt));
	}
	return !!finding.location?.trim() && !!finding.change?.trim();
}

export async function normalizeReview(
	result: ReviewResult,
	stage: StageKey,
	cwd: string,
	rerun: Rerun,
): Promise<NormalizedReview> {
	const blockers: Finding[] = [];
	const notes: Finding[] = [];
	const downgraded: string[] = [];
	for (const finding of result.findings) {
		if (finding.severity !== "blocker") {
			notes.push(finding);
		} else if (await isProven(finding, stage, cwd, rerun)) {
			blockers.push(finding);
		} else {
			notes.push(finding);
			downgraded.push(finding.title);
		}
	}
	return { verdict: blockers.length > 0 ? "fail" : "pass", blockers, notes, downgraded };
}
