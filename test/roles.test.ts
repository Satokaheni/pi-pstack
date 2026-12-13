import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadRoles, parseRole, RoleError } from "../extensions/pstack/roles.ts";

const CODE_WRITER = `---
name: code-writer
description: Writes code for one story from its implementation plan, BDD style
model: anthropic/claude-haiku-4-5
thinking: off
readonly: false
kind: author        # author | reviewer | worker
skills: []          # pstack skills the role reads before working, e.g. [deslop]
---
You write the code for one story...
`;

test("parses a role", () => {
	const role = parseRole(CODE_WRITER, "code-writer.md");
	assert.ok(role);
	assert.equal(role.name, "code-writer");
	assert.equal(role.description, "Writes code for one story from its implementation plan, BDD style");
	assert.equal(role.model, "anthropic/claude-haiku-4-5");
	assert.equal(role.thinking, "off");
	assert.equal(role.readonly, false);
	assert.equal(role.kind, "author");
	assert.deepEqual(role.skills, []);
	assert.equal(role.instructions, "You write the code for one story...");
	assert.equal(role.source, "code-writer.md");
});

test("CRLF and BOM parse like LF", () => {
	const lf = parseRole(CODE_WRITER, "lf.md");
	const crlf = parseRole(`\uFEFF${CODE_WRITER.replace(/\n/g, "\r\n")}`, "crlf.md");
	assert.ok(lf && crlf);
	assert.deepEqual({ ...crlf, source: "" }, { ...lf, source: "" });
});

test("persona file is not a role", () => {
	assert.equal(parseRole("---\nname: poteto-agent\ndescription: A persona\n---\nBody\n", "p.md"), undefined);
});

test("rejects model without provider", () => {
	const text = CODE_WRITER.replace("anthropic/claude-haiku-4-5", "claude-haiku-4-5");
	assert.throws(
		() => parseRole(text, "bad.md"),
		(err) => err instanceof RoleError && err.message.includes("bad.md") && err.message.includes("model"),
	);
});

test("first dir wins", () => {
	const a = fs.mkdtempSync(path.join(os.tmpdir(), "roles-a-"));
	const b = fs.mkdtempSync(path.join(os.tmpdir(), "roles-b-"));
	try {
		for (const dir of [a, b]) {
			fs.mkdirSync(path.join(dir, "agents"));
			fs.writeFileSync(path.join(dir, "agents", "code-writer.md"), CODE_WRITER);
		}
		const role = loadRoles([a, b]).get("code-writer");
		assert.ok(role);
		assert.ok(role.source.startsWith(a));
	} finally {
		fs.rmSync(a, { recursive: true, force: true });
		fs.rmSync(b, { recursive: true, force: true });
	}
});

test("rejects non-boolean readonly", () => {
	const text = CODE_WRITER.replace("readonly: false", "readonly: yes");
	assert.throws(
		() => parseRole(text, "bad.md"),
		(err) => err instanceof RoleError && err.message.includes("bad.md") && err.message.includes("readonly"),
	);
});

test("rejects non-list skills", () => {
	const text = CODE_WRITER.replace("skills: []", "skills: deslop");
	assert.throws(
		() => parseRole(text, "bad.md"),
		(err) => err instanceof RoleError && err.message.includes("bad.md") && err.message.includes("skills"),
	);
});

test("one pair of matching quotes around a frontmatter value is dropped", () => {
	const role = parseRole(`---\nname: "code-writer"\ndescription: 'Writes code'\nmodel: "anthropic/claude-haiku-4-5"\nthinking: off\nreadonly: false\nkind: author\n---\nbody`, "q.md");
	assert.ok(role);
	assert.equal(role.name, "code-writer");
	assert.equal(role.description, "Writes code");
	assert.equal(role.model, "anthropic/claude-haiku-4-5");
	assert.equal(parseRole(`---\nname: x\ndescription: "it's \\"fine\\"'\nmodel: a/b\nthinking: off\nreadonly: false\nkind: author\n---\n`, "m.md")?.description, `"it's \\"fine\\"'`);
});
