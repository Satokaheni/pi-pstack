// The host side of the isolation probe (sandbox/probe.mjs): the canary it looks for, and what its answer means.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Engine } from "./engine.ts";

const NO_RESULT = "the probe gave no result";

/** Writes ~/.pi/agent/pstack/canary with a fresh random token and returns the token. */
export function writeCanary(home: string): string {
	const dir = join(home, ".pi", "agent", "pstack");
	mkdirSync(dir, { recursive: true });
	const token = randomBytes(16).toString("hex");
	writeFileSync(join(dir, "canary"), token, { mode: 0o600 });
	return token;
}

/** Parses probe.mjs's JSON output: { found: string[] }. Unparseable output counts as found: ["the probe gave no result"]. */
export function parseProbe(stdout: string): string[] {
	try {
		const parsed: unknown = JSON.parse(stdout);
		const found = (parsed as { found?: unknown } | null)?.found;
		if (Array.isArray(found) && found.every((item) => typeof item === "string")) return found;
	} catch {
		// garbage: below
	}
	return [NO_RESULT];
}

/** The section 6 status line. `engine` is undefined when no container engine answered. */
export function probeStatus(engine: Engine | undefined, found: string[], outside: string[]): string {
	if (!engine) return "not isolated: no container engine answered";
	if (found.length > 0) return `not isolated: probe found ${found.join(", ")}`;
	return outside.length > 0 ? `isolated: ${engine} (outside: ${outside.join(", ")})` : `isolated: ${engine}`;
}
