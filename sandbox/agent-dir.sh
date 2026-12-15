#!/bin/sh
# agent-dir.sh: makes /home/agent/pi-agent, Pi's agent folder at run time (PI_CODING_AGENT_DIR), from the image's
# read-only /opt/pi-agent. Pi writes into its agent folder: settings.json, auth.json and trust.json with a .lock folder
# beside each, crashes.json, models-store.json, and the folders sessions/ and tmp/. So files and those folders are
# copied, and every other folder (npm/, git/: the installed packages) is linked. fd and rg come from the image, so Pi
# downloads nothing into bin/.
set -eu

src=/opt/pi-agent
dst=/home/agent/pi-agent

mkdir -p "$dst"
for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
	# A pattern that matched nothing stays as written.
	[ -e "$entry" ] || continue
	name=${entry##*/}
	rm -rf "${dst:?}/$name"
	if [ -d "$entry" ]; then
		case "$name" in
			sessions | tmp) cp -R "$entry" "$dst/$name" ;;
			*) ln -s "$entry" "$dst/$name" ;;
		esac
	else
		cp "$entry" "$dst/$name"
	fi
done

# The user's own skill folders, when pstack mounted them (read-only, from ~/.pi/agent/skills and ~/.agents/skills). Pi
# 1.10 scans <agentDir>/skills and $HOME/.agents/skills and follows a linked folder, so each mount is linked in place.
# A link inside a skill folder that points outside it does not resolve here.
user_skills=/opt/pstack/user-skills
if [ -d "$user_skills/pi-agent" ]; then
	rm -rf "${dst:?}/skills"
	ln -s "$user_skills/pi-agent" "$dst/skills"
fi
if [ -d "$user_skills/agents" ]; then
	mkdir -p /home/agent/.agents
	rm -rf /home/agent/.agents/skills
	ln -s "$user_skills/agents" /home/agent/.agents/skills
fi

# Pi stores a local package's path relative to the agent folder (/opt/pstack as ../pstack), which would not resolve
# from here, so the copy names local packages by absolute path.
if [ -f "$src/settings.json" ]; then
	node -e '
const fs = require("fs");
const path = require("path");
const [from, to] = process.argv.slice(1);
const settings = JSON.parse(fs.readFileSync(from, "utf8"));
const relative = (s) => typeof s === "string" && !s.includes(":") && !s.startsWith("/") && !s.startsWith("~");
const absolute = (s) => (relative(s) ? path.resolve(path.dirname(from), s) : s);
if (Array.isArray(settings.packages)) {
	settings.packages = settings.packages.map((p) => (p && typeof p === "object" ? { ...p, source: absolute(p.source) } : absolute(p)));
}
fs.writeFileSync(to, JSON.stringify(settings, null, 2) + "\n");
' "$src/settings.json" "$dst/settings.json"
fi

# Search stays on Exa in the container too. pi-web-access reads this from the agent folder, so it is written on every
# start, after the copy above, and wins over one from the image. A read-only copy is removed first, since the copy
# keeps file modes and the redirect would fail under set -e.
# web-search: begin
rm -f "$dst/web-search.json"
printf '%s\n' '{"webSearch": {"allowedProviders": ["exa"]}}' > "$dst/web-search.json"
# web-search: end
