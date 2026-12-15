// The host side of the isolation probe (sandbox/probe.mjs): the canary it looks for, and what its answer means.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Engine } from "./engine.ts";

const NO_RESULT = "the probe gave no result";

const canaryFile = (home: string) => join(home, ".pi", "agent", "pstack", "canary");

/**
 * PSTACK_CANARY_PATH for the probe: the canary's host path with forward slashes, no drive colon and no leading slash
 * (C:\Users\z\... becomes C/Users/z/...), so the probe can look for it under whichever ancestor was mounted.
 */
export function canaryPathEnv(home: string): string {
	return canaryFile(home).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "");
}

/** Writes ~/.pi/agent/pstack/canary with a fresh random token and returns the token. */
export function writeCanary(home: string): string {
	const file = canaryFile(home);
	mkdirSync(dirname(file), { recursive: true });
	const token = randomBytes(16).toString("hex");
	writeFileSync(file, token, { mode: 0o600 });
	// mode only applies when the file is created.
	chmodSync(file, 0o600);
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
