import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCost } from "../extensions/pstack/dashboard.ts";
test("loads extension TypeScript", () => assert.equal(formatCost(0.5), "$0.50"));
