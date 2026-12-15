#!/usr/bin/env sh
# Sets up the Pi harness on a new macOS or Linux machine: Pi, the CodeGraph CLI, and the Pi packages
# this repo is built around (pi-pstack, pi-tuck, pi-codegraph, pi-web-access, agentmemory). Safe to run again.
#   sh setup/install.sh
set -eu
PSTACK_SOURCE="${PSTACK_SOURCE:-git:github.com/Satokaheni/pi-pstack}"

step() { printf '\033[36m==> %s\033[0m\n' "$1"; }

if ! command -v pi >/dev/null 2>&1; then
	step "Install Pi (official installer, also installs Node.js 22.19+ if needed)"
	curl -fsSL https://pi.dev/install.sh | sh
	export PATH="$HOME/.pi/agent/bin:$PATH"
fi
command -v npm >/dev/null 2>&1 || { echo "npm is not on PATH. Install Node.js 22.19+ and run this again." >&2; exit 1; }

step "Install the CodeGraph CLI 1.6.7 (used by pi-codegraph)"
npm install -g @colbymchenry/codegraph@1.6.7

step "Install pi-pstack (skills, subagents, Chat/Agents dashboard)"
pi install "$PSTACK_SOURCE"
step "Install pi-tuck 1.18.1 (model-free compaction)"
pi install npm:pi-tuck@1.18.1
step "Install pi-codegraph 0.10.0 (per-worktree CodeGraph)"
pi install npm:@henryqw/pi-codegraph@0.10.0
step "Install pi-web-access 0.48.0 (web search and page fetch for deep research)"
pi install npm:pi-web-access@0.48.0
# Only Exa may be used. A new web-search.json would hide an older one at ~/.pi, so write one only when neither exists.
# web-search: begin
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
if [ ! -e "$agent_dir/web-search.json" ] && [ ! -e "$HOME/.pi/web-search.json" ]; then
	mkdir -p "$agent_dir"
	printf '%s\n' '{"webSearch": {"allowedProviders": ["exa"]}}' > "$agent_dir/web-search.json"
fi
# web-search: end
step "Connect agentmemory 0.9.35 to Pi (local, no API key)"
npx -y @agentmemory/agentmemory@0.9.35 connect pi

cat <<'EOF'

Done. Next:
  1. Start the agentmemory daemon (it does not start on boot):  npx -y @agentmemory/agentmemory@0.9.35
  2. Open a new shell so PATH changes apply, then run:          pi
  3. Add a model provider before your first prompt:            pi auth login anthropic --api-key
EOF
