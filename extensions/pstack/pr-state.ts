import { execFile } from "node:child_process";
import { trustedEnv, userConfigProblem, withHooksDir } from "./credentials.ts";
import type { PrState, SubagentManager } from "./runner.ts";

export type PrStateFetcher = (url: string) => Promise<PrState | undefined>;

/** Ask GitHub for a PR's state through `gh`. Undefined when gh is missing, signed out or the call fails. */
export const ghPrState: PrStateFetcher = (url) =>
	// No gh with the user's credentials once their git, ssh or gh config changed under pstack.
	userConfigProblem() ? Promise.resolve(undefined) : withHooksDir((hooks) => new Promise<PrState | undefined>((resolve) => {
		execFile("gh", ["pr", "view", url, "--json", "state,isDraft"], { env: trustedEnv(hooks), timeout: 20_000, windowsHide: true }, (error, stdout) => {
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
	}));

const isFinal = (state: PrState | undefined) => state === "closed" || state === "merged";

/** PRs watched besides the subagents' own, such as the story PRs the extension opens. */
export interface ExtraPrs {
	urls: () => Iterable<string>;
	onState: (url: string, state: PrState) => void;
}

/**
 * Keep each subagent's PR state current: check a PR as soon as its URL appears, then every
 * `intervalMs` until it is closed or merged. Returns a function that stops watching.
 */
export function watchPrStates(
	manager: SubagentManager,
	fetch: PrStateFetcher = ghPrState,
	intervalMs = 60_000,
	extra?: ExtraPrs,
): () => void {
	const checked = new Set<string>();
	const inFlight = new Set<string>();
	const extraStates = new Map<string, PrState>();

	const check = (url: string) => {
		if (inFlight.has(url)) return;
		inFlight.add(url);
		checked.add(url);
		void fetch(url)
			.then((state) => {
				if (!state) return;
				manager.setPrState(url, state);
				if (extra && extraStates.get(url) !== state) {
					extraStates.set(url, state);
					extra.onState(url, state);
				}
			})
			.finally(() => inFlight.delete(url));
	};
	const extraUrls = () => [...(extra?.urls() ?? [])];

	const unsubscribe = manager.subscribe(() => {
		for (const run of manager.runs) if (run.prUrl && !checked.has(run.prUrl)) check(run.prUrl);
		for (const url of extraUrls()) if (!checked.has(url)) check(url);
	});
	const timer = setInterval(() => {
		const urls = new Set(manager.runs.filter((run) => run.prUrl && !isFinal(run.prState)).map((run) => run.prUrl as string));
		for (const url of extraUrls()) if (!isFinal(extraStates.get(url))) urls.add(url);
		for (const url of urls) check(url);
	}, intervalMs);
	timer.unref?.();

	return () => {
		unsubscribe();
		clearInterval(timer);
	};
}
