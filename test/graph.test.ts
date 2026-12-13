import assert from "node:assert/strict";
import { test } from "node:test";
import { computeWaves, GraphError, type StorySpec } from "../extensions/pstack/graph.ts";

function story(id: string, dependsOn: string[] = []): StorySpec {
	return { id, title: id, acceptance: [], dependsOn };
}

test("chain gives three waves", () => {
	const waves = computeWaves([story("a"), story("b", ["a"]), story("c", ["b"])]);
	assert.deepEqual(waves, [["a"], ["b"], ["c"]]);
});

test("diamond", () => {
	const waves = computeWaves([story("a"), story("b", ["a"]), story("c", ["a"]), story("d", ["b", "c"])]);
	assert.deepEqual(waves, [["a"], ["b", "c"], ["d"]]);
});

test("independent stories share wave 1 in input order", () => {
	assert.deepEqual(computeWaves([story("z"), story("y")]), [["z", "y"]]);
});

test("unknown dependency names ids", () => {
	assert.throws(
		() => computeWaves([story("a", ["ghost"])]),
		(e: unknown) => e instanceof GraphError && e.message.includes("a") && e.message.includes("ghost"),
	);
});

test("cycle lists members", () => {
	assert.throws(
		() => computeWaves([story("a", ["b"]), story("b", ["a"]), story("c")]),
		(e: unknown) => e instanceof GraphError && /a/.test(e.message) && /b/.test(e.message) && !/\bc\b/.test(e.message.split(":").pop() ?? ""),
	);
});

test("duplicate id", () => {
	assert.throws(() => computeWaves([story("a"), story("a")]), GraphError);
});

test("self dependency", () => {
	assert.throws(() => computeWaves([story("a", ["a"])]), GraphError);
});

test("cycle lists exactly its members, not stories downstream of it", () => {
	let message = "";
	try {
		computeWaves([story("a", ["b"]), story("b", ["a"]), story("c", ["a"]), story("d")]);
	} catch (e) {
		assert.ok(e instanceof GraphError);
		message = e.message;
	}
	const members = message.split(":").pop()?.split(",").map((x) => x.trim()).sort();
	assert.deepEqual(members, ["a", "b"]);
});
