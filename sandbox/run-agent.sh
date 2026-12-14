#!/bin/sh
# run-agent.sh <runId> <cmd...>: runs cmd as the leader of a new process group and records the group in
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
# setsid makes the inner sh a session and group leader, so its pid is the pgid; -w keeps the exit status
# when setsid has to fork.
exec setsid -w sh -c 'echo "$$" > "$1"; shift; exec "$@"' sh "/tmp/pstack-runs/$run_id.pgid" "$@"
