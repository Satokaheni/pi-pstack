# Sets up the Pi harness on a new Windows machine: Pi, the CodeGraph CLI, and the Pi packages
# this repo is built around (pi-pstack, pi-tuck, pi-codegraph, pi-web-access, agentmemory). Safe to run again.
#   powershell -ExecutionPolicy Bypass -File setup\install.ps1
param(
	[string]$PstackSource = 'git:github.com/Satokaheni/pi-pstack'
)
$ErrorActionPreference = 'Stop'

function Update-SessionPath {
	$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Invoke-Step([string]$Name, [scriptblock]$Body) {
	Write-Host "==> $Name" -ForegroundColor Cyan
	& $Body
	if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "$Name failed (exit $LASTEXITCODE)" }
}

Update-SessionPath

if (-not (Get-Command pi -ErrorAction SilentlyContinue)) {
	Invoke-Step 'Install Pi (official installer, also installs Node.js 22.19+ if needed)' {
		Invoke-RestMethod https://pi.dev/install.ps1 | Invoke-Expression
	}
	Update-SessionPath
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'npm is not on PATH. Install Node.js 22.19+ and run this again.' }

Invoke-Step 'Install the CodeGraph CLI 1.6.7 (used by pi-codegraph)' { npm install -g '@colbymchenry/codegraph@1.6.7' }
Update-SessionPath

Invoke-Step 'Install pi-pstack (skills, subagents, Chat/Agents dashboard)' { pi install $PstackSource }
Invoke-Step 'Install pi-tuck 1.18.1 (model-free compaction)' { pi install 'npm:pi-tuck@1.18.1' }
Invoke-Step 'Install pi-codegraph 0.10.0 (per-worktree CodeGraph)' { pi install 'npm:@henryqw/pi-codegraph@0.10.0' }
Invoke-Step 'Install pi-web-access 0.48.0 (web search and page fetch for deep research)' { pi install 'npm:pi-web-access@0.48.0' }
# Only Exa may be used. This looks for web-search.json where pi-web-access 0.48.0 does (PI_CODING_AGENT_DIR and nowhere
# else; or XDG_CONFIG_HOME\pi, then ~\.pi; or ~\.pi\agent, then ~\.pi) and writes one only when it would find none.
# web-search: begin
$older = Join-Path $env:USERPROFILE '.pi\web-search.json'
if ($env:PI_CODING_AGENT_DIR) {
	$searchDir = $env:PI_CODING_AGENT_DIR
	$older = $null
} elseif ($env:XDG_CONFIG_HOME) {
	$searchDir = Join-Path $env:XDG_CONFIG_HOME 'pi'
} else {
	$searchDir = Join-Path $env:USERPROFILE '.pi\agent'
}
$searchFile = Join-Path $searchDir 'web-search.json'
if (-not (Test-Path -LiteralPath $searchFile) -and -not ($older -and (Test-Path -LiteralPath $older))) {
	New-Item -ItemType Directory -Force $searchDir | Out-Null
	[IO.File]::WriteAllText($searchFile, '{"webSearch": {"allowedProviders": ["exa"]}}' + "`n")
}
# web-search: end
Invoke-Step 'Connect agentmemory 0.9.35 to Pi (local, no API key)' { npx -y '@agentmemory/agentmemory@0.9.35' connect pi }

Write-Host ''
Write-Host 'Done. Next:' -ForegroundColor Green
Write-Host '  1. Start the agentmemory daemon (it does not start on boot):  npx -y @agentmemory/agentmemory@0.9.35'
Write-Host '  2. Open a NEW terminal so PATH changes apply, then run:       pi'
Write-Host '  3. Add a model provider before your first prompt:            pi auth login anthropic --api-key'
