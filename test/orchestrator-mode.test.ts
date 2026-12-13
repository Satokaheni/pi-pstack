import assert from "node:assert/strict";
import { test } from "node:test";
import { isForbiddenRemote, isForbiddenTool, issueWriterProblem, isWriteCommand, ORCHESTRATOR_TOOLS, toolBlocked } from "../extensions/pstack/orchestrator-mode.ts";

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
	"git push origin HEAD:refs/heads/pstack/s1-a3",
	"git push origin pstack/s1-a3",
	"git push",
	"git push origin HEAD",
	"git log --merges",
	"echo 'gh pr merge 3'",
	"gh auth status",
	"git config --get user.email",
	"git config user.name",
	'grep -rn "deleteRef" src',
	"rg mergePullRequest docs",
	"node --version",
	"node --test",
	"python -m pytest",
	"cat input.txt | python script.py",
	"node -e \"console.log(1+1)\"",
	"python -c 'print(42)'",
	"curl -s https://api.github.com/repos/o/r/pulls/1",
	"curl https://example.com -d x=1",
	"timeout 60 npm test",
	"env FOO=1 npm test",
	"echo $HOME",
	'git commit -m "fix: gh pr merge handling"',
	"grep -rn GITHUB_TOKEN .github/workflows",
];

test("forbidden remote commands are named", () => {
	for (const command of FORBIDDEN) assert.ok(isForbiddenRemote(command), command);
	assert.match(isForbiddenRemote("gh pr merge 12") ?? "", /gh pr merge/);
});

test("ordinary remote commands are allowed", () => {
	for (const command of ALLOWED_REMOTE) assert.equal(isForbiddenRemote(command), undefined, command);
});

// The final review's bypass spellings (C1), plus the ruling's widened list. Every one must be refused.
const BYPASSES = [
	// GraphQL mutations that merge, auto-merge or move branch refs
	`gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:"X"}){clientMutationId}}'`,
	`gh api graphql -f query='mutation{deleteRef(input:{refId:"X"}){clientMutationId}}'`,
	`gh api graphql -f query='mutation{enablePullRequestAutoMerge(input:{pullRequestId:"X"}){clientMutationId}}'`,
	`gh api graphql -f query='mutation{updateRef(input:{refId:"X",oid:"Y"}){clientMutationId}}'`,
	"gh api graphql --input q.json",
	"gh api graphql -F query=@q.graphql",
	// a shell reading its program from stdin
	"echo 'gh pr merge 1' | bash",
	"echo 'gh pr merge 1' | sh",
	"bash <<< 'gh pr merge 1'",
	"bash -s <<< 'gh pr merge 1'",
	"bash <<'EOF'\ngh pr merge 1\nEOF",
	"echo 'x' | python",
	// wrappers and their options
	"env -i gh pr merge 1",
	"env -S 'gh pr merge 1'",
	"timeout 60 gh pr merge 1",
	"timeout -s KILL 60 gh pr merge 1",
	"nice gh pr merge 1",
	"nice -n 5 gh pr merge 1",
	"sudo -u me gh pr merge 1",
	"stdbuf -oL gh pr merge 1",
	"nohup gh pr merge 1",
	"command gh pr merge 1",
	"exec gh pr merge 1",
	// pushes onto the base branch, wildcards, --prune, --all
	"git push origin HEAD:main",
	"git push origin :pstack/s1",
	"git push origin pstack/x:refs/heads/main",
	"git push origin main",
	"git push origin refs/heads/master",
	"git push origin HEAD:feature",
	"git push --prune origin 'refs/heads/*:refs/heads/*'",
	"git push --all origin",
	"git push -o merge_request.merge_when_pipeline_succeeds origin pstack/s1",
	// aliases and credentials
	"git -c alias.p='push --delete' p origin x",
	"git config alias.p 'push --delete'",
	"git config --global alias.p 'push --delete'",
	"gh alias set m 'pr merge' && gh m 1",
	"git -c credential.helper=manager push origin pstack/s1",
	"git credential fill",
	"gh auth token",
	"gh auth status --show-token",
	"GH_CONFIG_DIR=$APPDATA/gh gh pr view 1",
	"export GH_TOKEN=abc",
	"unset GIT_CONFIG_COUNT",
	"env -u GIT_CONFIG_COUNT git status",
	// interpreters
	"node -e \"require('child_process').execSync('gh pr merge 1')\"",
	"python -c \"import os; os.system('gh pr merge 1')\"",
	"python3 -c \"import requests; requests.put('https://api.github.com/repos/o/r/pulls/1/merge')\"",
	"perl -e \"system('git push origin --delete x')\"",
	// REST without gh
	'curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge -H "Authorization: token $(gh auth token)"',
	"curl -X DELETE https://api.github.com/repos/o/r/git/refs/heads/b",
	"curl -d '{}' https://api.github.com/repos/o/r/merges",
	"wget --method=PUT https://api.github.com/repos/o/r/pulls/1/merge",
	"Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/pulls/1/merge",
	// variable indirection
	"G=gh; $G pr merge 1",
	'"$G" pr merge 1',
	"$(which gh) pr merge 1",
	// PowerShell
	"Invoke-Expression 'gh pr merge 1'",
	'iex "gh pr merge 1"',
	"Start-Process gh -ArgumentList 'pr','merge','1'",
	"Invoke-Command -ScriptBlock { gh pr merge 1 }",
	"pwsh -EncodedCommand ZwBoACAAcAByACAAbQBlAHIAZwBlACAAMQA=",
];

for (const command of BYPASSES) {
	test(`remote guard refuses: ${JSON.stringify(command)}`, () => assert.ok(isForbiddenRemote(command), command));
}

test("a heredoc body is data, not commands, unless a shell reads it", () => {
	const issue = "gh issue create --title Cart --body-file - <<'EOF'\nThe user can merge carts.\ngit push origin main is done by the user.\nEOF";
	assert.equal(isForbiddenRemote(issue), undefined);
	assert.ok(isForbiddenRemote("sh <<EOF\ngh pr merge 1\nEOF"));
});

const ISSUE_WRITER_ALLOWED = [
	"gh repo view --json nameWithOwner",
	"gh label list",
	"gh issue create --title \"Checkout\" --body-file - <<'EOF'\n- [ ] works\nPart of #3\nEOF",
	"gh issue create --title x --body-file body.md --label feature",
	"gh issue view 12",
	'gh issue list --search "Checkout flow"',
	"gh api repos/{owner}/{repo}/issues/12 --jq .id",
	"gh api repos/o/r/issues/12",
	"gh api repos/{owner}/{repo}/issues/3/sub_issues -F sub_issue_id=99887766",
	"gh repo view --json nameWithOwner && gh label list",
];

const ISSUE_WRITER_REFUSED = [
	"gh pr list",
	"gh auth token",
	"git status",
	"ls",
	"gh issue close 3",
	"gh issue edit 3 --title x",
	"gh api repos/o/r/issues/12 -X PATCH -f state=closed",
	"gh api repos/o/r/issues/12 --method DELETE",
	"gh api repos/o/r/issues/12 -f title=x",
	"gh api repos/o/r/issues/12 --input x.json",
	"gh api graphql -f query='{viewer{login}}'",
	"gh api repos/o/r/pulls/12",
	"gh api repos/o/r/issues/3/sub_issues -F sub_issue_id=1 -F extra=2",
	"gh api repos/o/r/issues/3/sub_issues -f sub_issue_id=1",
	"gh issue list | bash",
	"gh issue list | head",
	"echo $(gh auth token)",
	"gh issue view 1 > out.txt",
	"bash <<'EOF'\ngh issue list\nEOF",
	"gh issue view 1 <<< x",
	"env gh issue list",
];

test("non-shell tools that merge or delete refs are refused by name", () => {
	for (const name of ["merge_pull_request", "mcp__github__merge_pull_request", "delete_branch", "github_deleteBranch", "delete-ref", "update_ref", "mcp__git__git_merge"]) {
		assert.equal(isForbiddenTool(name), true, name);
	}
	for (const name of ["bash", "read", "task", "submit_result", "mcp__github__create_pull_request", "mcp__github__get_pull_request"]) {
		assert.equal(isForbiddenTool(name), false, name);
	}
});

test("issue-writer bash: only its gh issue commands", () => {
	for (const command of ISSUE_WRITER_ALLOWED) assert.equal(issueWriterProblem(command), undefined, command);
	for (const command of ISSUE_WRITER_REFUSED) assert.ok(issueWriterProblem(command), command);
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
	// M10
	"git branch -D old",
	"git branch new-branch",
	"git branch -m a b",
	"git tag v1",
	"git tag -d v1",
	"git config user.name x",
	"git config --global core.editor vim",
	"git update-ref refs/heads/x HEAD",
	"git symbolic-ref HEAD refs/heads/x",
	"git notes add -m x",
	"node -e \"require('fs').appendFileSync('a','x')\"",
	"node -e \"fs.copyFileSync('a','b')\"",
	"node -e \"fs.unlinkSync('a')\"",
	"node -e \"fs.renameSync('a','b')\"",
	"node -e \"fs.mkdirSync('d')\"",
	"node -e \"fs.rmSync('d')\"",
	"python -c \"import shutil; shutil.copy('a','b')\"",
	"python -c \"import os; os.remove('a')\"",
	"python -c \"open('a','a')\"",
	"python3 -c \"import pathlib; pathlib.Path('a').unlink()\"",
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
	// M10
	"git branch",
	"git branch -a",
	"git branch --list 'p*'",
	"git branch -vv",
	"git branch --show-current",
	"git tag",
	"git tag -l",
	"git tag --list 'v*'",
	"git config --get user.name",
	"git config user.name",
	"git config --list",
	"git config -l",
	"python -c \"print(open('a').read())\"",
];

for (const cmd of WRITES) {
	test(`write: ${cmd}`, () => assert.equal(isWriteCommand(cmd), true));
}
for (const cmd of READS) {
	test(`read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isWriteCommand(cmd), false));
}
