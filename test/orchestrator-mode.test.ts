import assert from "node:assert/strict";
import { test } from "node:test";
import { isForbiddenRemote, isWriteCommand, ORCHESTRATOR_TOOLS, toolBlocked } from "../extensions/pstack/orchestrator-mode.ts";

test("the orchestrator keeps only read-only tools, bash and its own", () => {
	assert.deepEqual([...ORCHESTRATOR_TOOLS], ["read", "grep", "find", "ls", "bash", "task", "task_control", "epic", "todo", "ask_user"]);
});

test("toolBlocked: allowlist, then the bash write guard", () => {
	const allowed = new Set(["read", "bash", "mcp__docs__search"]);
	assert.equal(toolBlocked("read", undefined, allowed), false);
	assert.equal(toolBlocked("mcp__docs__search", undefined, allowed), false);
	for (const name of ["edit", "write", "powershell", "mcp__fs__write_file"]) assert.equal(toolBlocked(name, "x", allowed), true, name);
	assert.equal(toolBlocked("bash", "git status", allowed), false);
	assert.equal(toolBlocked("bash", "echo x > f", allowed), true);
});

const FORBIDDEN = [
	"gh pr merge 12",
	"gh pr merge https://github.com/o/r/pull/12 --squash",
	"gh -R o/r pr merge 12",
	"gh pr close 12 --delete-branch",
	"gh pr close 12 -d",
	"gh api -X DELETE repos/o/r/git/refs/heads/b",
	"gh api --method=delete repos/o/r/issues/1/labels/x",
	"gh api -XDELETE repos/o/r/branches/b",
	"gh api repos/o/r/pulls/12/merge -X PUT",
	"gh api repos/o/r/merges -f base=main -f head=b",
	"gh api repos/o/r/git/refs/heads/b",
	"git push origin --delete b",
	"git push -d origin b",
	"git push origin :b",
	"git push origin +:refs/heads/b",
	"git push --mirror",
	"git -C repo push origin --delete b",
	"bash -c 'gh pr merge 3'",
	"echo $(gh pr merge 3)",
	"ls && sudo gh pr merge 3",
	"echo 3 | xargs gh pr merge",
	"pwsh -Command \"gh pr merge 3\"",
];

const ALLOWED_REMOTE = [
	"gh pr view 12",
	"gh pr create --draft --title x",
	"gh pr close 12",
	"gh pr ready 12",
	"gh api repos/o/r/pulls/12",
	"gh api -X PATCH repos/o/r/issues/1 -f state=closed",
	"git push -u origin pstack/s1",
	"git push origin HEAD:refs/heads/b",
	"git log --merges",
	"echo 'gh pr merge 3'",
];

test("forbidden remote commands are named", () => {
	for (const command of FORBIDDEN) assert.ok(isForbiddenRemote(command), command);
	assert.match(isForbiddenRemote("gh pr merge 12") ?? "", /gh pr merge/);
});

test("ordinary remote commands are allowed", () => {
	for (const command of ALLOWED_REMOTE) assert.equal(isForbiddenRemote(command), undefined, command);
});

const WRITES = [
	"echo x > a.txt",
	"echo x >> a.txt",
	"echo x>a.txt",
	"cat a 2> err.log",
	"sed -i s/a/b/ f",
	"sed -i.bak s/a/b/ f",
	"sed -ni p f",
	"git commit -m x",
	"git add .",
	"git -C sub push",
	"ls && rm f",
	"ls; mv a b",
	"cat a | tee out.txt",
	"cp a b",
	"mkdir d",
	"touch f",
	"chmod +x f",
	"ln -s a b",
	"npm install",
	"pnpm add left-pad",
	"yarn remove x",
	"bun i",
	"pip install requests",
	"npx something",
	'python -c "open(\'f\',\'w\').write(\'x\')"',
	"node -e \"require('fs').writeFileSync('f','x')\"",
	// rulings
	"FOO=1 rm x",
	"sudo rm x",
	"FOO=1 sudo git commit -m x",
	"/bin/rm x",
	"/usr/bin/git push",
	"echo hi >out.txt 2>&1",
	"echo \"a\" > 'b c.txt'",
	"rg \"a>b\" && rm f",
	"echo 'a && b' ; rm f",
	// nested shells, substitutions, eval, xargs, find
	'bash -c "rm x"',
	"sh -c 'echo a > f'",
	'zsh -c "ls && touch f"',
	'pwsh -Command "rm x"',
	'powershell -c "rm x"',
	"cmd /c rm x",
	"echo $(rm x)",
	'echo "a $(touch f) b"',
	"echo `rm x`",
	"echo $(echo $(rm x))",
	"eval ls",
	"xargs rm",
	"ls | xargs -n1 rm",
	"find . -delete",
	"find . -name x -exec rm {} \\;",
	"find . -exec mv {} d +",
	// compound keywords, grouping, background
	"for f in a b; do rm $f; done",
	"if true; then git commit -m x; fi",
	"if true; then echo a; else rm x; fi",
	"while true; do touch f; done",
	"(rm x)",
	"{ rm x; }",
	"! rm x",
	"ls & rm f",
	"sleep 1 & git push",
	"git rm f",
	"git clean -fd",
	"git pull",
	"git mv a b",
	"git revert HEAD",
	"git worktree add ../w",
	"npm ci",
	"npm update",
	"npm exec foo",
	"echo x > /dev/stdoutfile",
];

const READS = [
	"git status",
	"git diff main",
	"git log --oneline",
	"rg foo",
	"cat a 2>&1",
	"ls > /dev/null",
	"ls >/dev/null 2>&1",
	"ls 2>/dev/null",
	"ls > NUL",
	"ls > nul",
	"echo x >&2",
	"gh pr view 1",
	"npm run test",
	"python -c \"print(1)\"",
	"node script.js",
	"pip list",
	"",
	// rulings
	'rg "a>b"',
	"rg 'a>b' src",
	'echo "rm -rf x && touch y"',
	"echo 'a | b ; c'",
	"FOO=1 ls",
	"sudo ls",
	"/bin/ls -la",
	"cat a | grep b && ls",
	'bash -c "ls -la"',
	"cmd /c dir",
	"echo $(date)",
	"echo '$(rm x)'",
	"echo `date`",
	"xargs grep x",
	"ls | xargs -n1 cat",
	"find . -name x",
	"find . -name x -exec grep y {} \\;",
	"echo x > /dev/stdout",
	"echo x >/dev/stderr",
	"ls &> /dev/null",
	"ls >&2",
	"cat a 2>&1 | grep b",
	"for f in a b; do cat $f; done",
	"if true; then git status; fi",
	"(ls)",
	"{ ls; }",
	"! grep x f",
	"ls & ls",
];

for (const cmd of WRITES) {
	test(`write: ${cmd}`, () => assert.equal(isWriteCommand(cmd), true));
}
for (const cmd of READS) {
	test(`read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isWriteCommand(cmd), false));
}
