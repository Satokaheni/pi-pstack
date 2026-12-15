// One orchestrator per repository for the life of the Pi process. /new, /resume, /fork and /reload load the
// extension again; the new runtime adopts the core (runs, epic, merged PRs, effects in flight, rubber ducks) and only rebinds Pi.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Ducks } from "./duck.ts";
import type { HerdrBlocked } from "./herdr.ts";
import type { Timings } from "./estimate.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { newInstanceId, type Owner } from "./owners.ts";
import type { Resume } from "./resume.ts";
import type { SubagentManager } from "./runner.ts";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The Pi of the live session. A replaced session's Pi throws when used, so every call goes through here. */
export class PiLink {
	private pi: ExtensionAPI | undefined;
	/** What was dropped, newest last: a call with no live session, or one that threw. */
	readonly dropped: string[] = [];

	constructor(private readonly logFile?: string) {}

	bind(pi: ExtensionAPI): void {
		this.pi = pi;
	}

	/** Forgets `pi` if it is still the bound one. */
	unbind(pi: ExtensionAPI): void {
		if (this.pi === pi) this.pi = undefined;
	}

	get live(): ExtensionAPI | undefined {
		return this.pi;
	}

	/** Runs `use` on the live Pi. With no live session, or when it throws, logs and drops it. Never throws. */
	call<T>(what: string, use: (pi: ExtensionAPI) => T): T | undefined {
		const pi = this.pi;
		if (!pi) {
			this.drop(what, "no live session");
			return undefined;
		}
		try {
			return use(pi);
		} catch (error) {
			this.drop(what, errorText(error));
			return undefined;
		}
	}

	private drop(what: string, why: string): void {
		const line = `${new Date().toISOString()} pstack dropped ${what}: ${why}`;
		this.dropped.push(line);
		if (this.dropped.length > 100) this.dropped.shift();
		this.write(line);
	}

	/** Appends a line to pstack.log, for what goes wrong out of sight (clearing old containers, say). Never throws. */
	log(text: string): void {
		this.write(`${new Date().toISOString()} ${text}`);
	}

	private write(line: string): void {
		if (!this.logFile) return;
		try {
			mkdirSync(dirname(this.logFile), { recursive: true });
			appendFileSync(this.logFile, `${line}\n`);
		} catch {
			// The log is best effort.
		}
	}
}

export interface Core {
	/** The main checkout root, or the session directory outside git. */
	key: string;
	link: PiLink;
	manager: SubagentManager;
	orchestrator: Orchestrator;
	/** The rubber duck runs and the last ask_user, which every question to the user is checked against. */
	ducks: Ducks;
	/** Stops the PR watcher. */
	stopWatch: () => void;
	/** This Pi process as an epic owner (processOwner()): only one window on a checkout drives its epic. */
	owner: Owner;
	/** Stops the owner's heartbeat and the ownership check that runs with it. Called at quit; a reload keeps them. */
	stopOwner: () => void;
	/** The runs a restart cut off, from the run record in the main checkout. None outside git or in a subagent's Pi. */
	resume?: Resume;
	/** How long earlier runs took, for the time left. A core of an older pstack has none. */
	timings?: Timings;
	/** What herdr is told is blocked on the user. Made by the main session with a TUI, so a core of an older pstack has none. */
	herdr?: HerdrBlocked;
	/** The conversation open now, or the last one while none is; `ui` undefined without one. Set at every session start. */
	session?: { id: string; ui: ExtensionContext["ui"] | undefined };
	/** The offer of cut-off runs under way, if any. It never rejects. */
	resuming?: Promise<unknown>;
}

const REGISTRY = Symbol.for("pi-pstack.orchestrator-cores");
const OWNER = Symbol.for("pi-pstack.owner");

/** This Pi process as an epic owner: one instance id for the life of the process, the same after every reload. */
export function processOwner(): Owner {
	const global = globalThis as { [OWNER]?: Owner };
	global[OWNER] ??= { instance: newInstanceId(), pid: process.pid };
	return global[OWNER];
}

/** The process-wide cores by key. It lives on globalThis because each reload imports this module again. */
export function cores(): Map<string, Core> {
	const global = globalThis as { [REGISTRY]?: Map<string, Core> };
	global[REGISTRY] ??= new Map();
	return global[REGISTRY];
}
