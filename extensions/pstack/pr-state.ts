import { execFile } from "node:child_process";
import type { PrState, SubagentManager } from "./runner.ts";

export type PrStateFetcher = (url: string) => Promise<PrState | undefined>;

/** Ask GitHub for a PR's state through `gh`. Undefined when gh is missing, signed out or the call fails. */
export const ghPrState: PrStateFetcher = (url) =>
	new Promise((resolve) => {
		execFile("gh", ["pr", "view", url, "--json", "state,isDraft"], { timeout: 20_000, windowsHide: true }, (error, stdout) => {
			if (error) return resolve(undefined);
			try {
				const { state, isDraft } = JSON.parse(stdout) as { state?: string; isDraft?: boolean };
				if (state === "MERGED") return resolve("merged");
				if (state === "CLOSED") return resolve("closed");
				if (state === "OPEN") return resolve(isDraft ? "draft" : "open");
				resolve(undefined);
			} catch {
				resolve(undefined);
			}
		});
	});

const isFinal = (state: PrState | undefined) => state === "closed" || state === "merged";

/**
 * Keep each subagent's PR state current: check a PR as soon as its URL appears, then every
 * `intervalMs` until it is closed or merged. Returns a function that stops watching.
 */
export function watchPrStates(manager: SubagentManager, fetch: PrStateFetcher = ghPrState, intervalMs = 60_000): () => void {
	const checked = new Set<string>();
	const inFlight = new Set<string>();

	const check = (url: string) => {
		if (inFlight.has(url)) return;
		inFlight.add(url);
		checked.add(url);
		void fetch(url)
			.then((state) => {
				if (state) manager.setPrState(url, state);
			})
			.finally(() => inFlight.delete(url));
	};

	const unsubscribe = manager.subscribe(() => {
		for (const run of manager.runs) if (run.prUrl && !checked.has(run.prUrl)) check(run.prUrl);
	});
	const timer = setInterval(() => {
		const urls = new Set(manager.runs.filter((run) => run.prUrl && !isFinal(run.prState)).map((run) => run.prUrl as string));
		for (const url of urls) check(url);
	}, intervalMs);
	timer.unref?.();

	return () => {
		unsubscribe();
		clearInterval(timer);
	};
}
