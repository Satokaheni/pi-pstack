import assert from "node:assert/strict";
import { test } from "node:test";
import { isWriteCommand, ORCHESTRATOR_REMOVED_TOOLS } from "../extensions/pstack/orchestrator-mode.ts";

test("removes edit and write tools", () => {
	assert.deepEqual([...ORCHESTRATOR_REMOVED_TOOLS], ["edit", "write"]);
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
	"find . -name x -exec rm {} \;",
	"find . -exec mv {} d +",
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
	"find . -name x -exec grep y {} \;",
];

for (const cmd of WRITES) {
	test(`write: ${cmd}`, () => assert.equal(isWriteCommand(cmd), true));
}
for (const cmd of READS) {
	test(`read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isWriteCommand(cmd), false));
}
