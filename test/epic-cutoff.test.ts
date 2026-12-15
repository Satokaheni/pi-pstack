import assert from "node:assert/strict";
import { test } from "node:test";
import { approve, checkSpawn, dismissAllCutOff, recordSpawn, resolveCutOff, startEpic, waitingOnCutOff, type EpicState } from "../extensions/pstack/epic.ts";
import { recoverAfterRestart } from "../extensions/pstack/store.ts";
import { DEFAULT_STEPS } from "../extensions/pstack/steps.ts";
import { DEFAULT_WORKFLOW } from "../extensions/pstack/workflow.ts";

/** A tiny epic whose story s1 is at code-review with run a3 recorded, and a project run e1. */
function running(): EpicState {
	let state = approve(startEpic("cut off", "tiny", Date.UTC(2026, 11, 14), DEFAULT_STEPS), DEFAULT_WORKFLOW);
	state.stories.s1.stage = "code-review";
	state = recordSpawn(state, "code-review", "s1", "a3");
	state.running = ["e1"];
	return state;
}

const WAIT = /^waiting on your choice for the cut-off .+ on s1: run \/resume-agents$/;

test("recoverAfterRestart keeps a recorded cut-off id and drops the others", () => {
	const state = running();
	state.stories.s1.running.push("a4");
	const snapshot = structuredClone(state);
	const recovered = recoverAfterRestart(state, new Set(["a3", "e1"]));
	assert.deepEqual(state, snapshot, "input is not mutated");
	assert.deepEqual(recovered.stories.s1.running, ["a3"]);
	assert.deepEqual(recovered.stories.s1.cutOff, ["a3"]);
	assert.deepEqual(recovered.running, ["e1"]);
	assert.deepEqual(recovered.cutOff, ["e1"]);
	const none = recoverAfterRestart(state, new Set());
	assert.deepEqual(none.stories.s1.running, []);
	assert.equal(none.stories.s1.cutOff, undefined);
	assert.equal(none.cutOff, undefined);
});

test("checkSpawn refuses with the waiting text while a cut-off run is undecided", () => {
	const recovered = recoverAfterRestart(running(), new Set(["a3"]));
	const check = checkSpawn(recovered, DEFAULT_WORKFLOW, "code-review", "s1", false);
	assert.equal(check.ok, false);
	assert.match(check.ok ? "" : check.reason, WAIT);
	assert.equal(waitingOnCutOff(recovered, "code-review", "s1"), check.ok ? "" : check.reason);
	assert.equal(waitingOnCutOff(recovered, "code-review", undefined).endsWith("on the epic: run /resume-agents"), true);
});

test("resolveCutOff continue keeps the run running; dismiss frees the step for a fresh spawn", () => {
	const recovered = recoverAfterRestart(running(), new Set(["a3"]));
	const kept = resolveCutOff(recovered, "a3", "continue");
	assert.deepEqual(kept.stories.s1.running, ["a3"]);
	assert.deepEqual(kept.stories.s1.cutOff ?? [], []);
	const freed = resolveCutOff(recovered, "a3", "dismiss");
	assert.deepEqual(freed.stories.s1.running, []);
	assert.deepEqual(freed.stories.s1.cutOff ?? [], []);
	assert.deepEqual(checkSpawn(freed, DEFAULT_WORKFLOW, "code-review", "s1", false), { ok: true });
	assert.deepEqual(recovered.stories.s1.cutOff, ["a3"], "input is not mutated");
});

test("dismissAllCutOff leaves no cutOff and no cut-off ids in running", () => {
	const state = running();
	state.stories.s1.running.push("a4");
	const recovered = recoverAfterRestart(state, new Set(["a3", "e1"]));
	const cleared = dismissAllCutOff(recovered);
	for (const track of [cleared, cleared.stories.s1]) {
		assert.deepEqual(track.cutOff ?? [], []);
		assert.equal(track.running.includes("a3") || track.running.includes("e1"), false);
	}
});
