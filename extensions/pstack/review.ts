import { isForbiddenRemote } from "./orchestrator-mode.ts";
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

/** True when the finding is proven; otherwise false, or why its command was refused. */
async function isProven(finding: Finding, stage: StageKey, cwd: string, rerun: Rerun): Promise<boolean | string> {
	if (!finding.proven) return false;
	if (RERUN_STAGES.has(stage)) {
		const command = finding.command?.trim();
		if (!command) return false;
		// The command is the reviewer's text: the remote guard applies as it does to the reviewer's own bash.
		const refused = isForbiddenRemote(command);
		if (refused) return `command refused: ${refused}`;
		const run = await rerun(command, cwd);
		if (run.timedOut) return false;
		// A quoted excerpt must show up. Without one, a failing exit proves it, but not a command that could not start (126, 127, a spawn error or a kill).
		if (finding.excerpt) return run.output.includes(finding.excerpt);
		return run.code !== null && run.code !== 0 && run.code !== 126 && run.code !== 127;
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
		} else {
			const proven = await isProven(finding, stage, cwd, rerun);
			if (proven === true) {
				blockers.push(finding);
				continue;
			}
			notes.push(finding);
			downgraded.push(typeof proven === "string" ? `${finding.title} (${proven})` : finding.title);
		}
	}
	return { verdict: blockers.length > 0 ? "fail" : "pass", blockers, notes, downgraded };
}
