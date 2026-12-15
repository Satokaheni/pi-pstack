#!/bin/sh
# run-agent.sh <runId> <cmd...>: runs cmd in a new process group and records the group in
# /tmp/pstack-runs/<runId>.pgid, so stop-agent.sh can stop the command and everything it started.
set -eu

if [ "$#" -lt 2 ]; then
	echo "usage: run-agent.sh <runId> <cmd...>" >&2
	exit 2
fi
run_id=$1
shift
# The id names a file, so it may not carry a path.
case "$run_id" in
	'' | . | .. | *[!A-Za-z0-9._-]*)
		echo "run-agent.sh: bad run id: $run_id" >&2
		exit 2
		;;
esac

mkdir -p /tmp/pstack-runs
# The leader shell stays as the group's leader (its pid is the pgid) and runs cmd in the foreground, so stdin, stdout
# and the exit status pass through, and the pgid file goes when cmd ends. A stale file could name a reused pid later.
# Signals reach cmd through the group (stop-agent.sh), not through this shell; the traps only turn them into an exit,
# which runs the EXIT trap.
leader='f=$1
shift
echo "$$" > "$f" || exit 1
trap "rm -f \"\$f\"" EXIT
trap "exit 129" HUP
trap "exit 130" INT
trap "exit 143" TERM
"$@"'
# -w keeps the exit status when setsid has to fork.
exec setsid -w sh -c "$leader" sh "/tmp/pstack-runs/$run_id.pgid" "$@"
