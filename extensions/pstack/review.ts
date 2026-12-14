import { isForbiddenRemote } from "./orchestrator-mode.ts";
import type { Finding, ReviewResult } from "./results.ts";

export type Rerun = (command: string, cwd: string) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

export interface NormalizedReview {
	verdict: "pass" | "fail";
	blockers: Finding[];
	notes: Finding[];
	downgraded: string[];
}

/**
 * True when the finding is proven; otherwise false, or why its command was refused.
 * A review step that reruns the tests proves a blocker by rerunning its command; any other proves it by location and change.
 */
async function isProven(finding: Finding, rerunTests: boolean, cwd: string, rerun: Rerun): Promise<boolean | string> {
	if (!finding.proven) return false;
	if (rerunTests) {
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
	rerunTests: boolean,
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
			const proven = await isProven(finding, rerunTests, cwd, rerun);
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
