#!/bin/sh
# stop-agent.sh <runId>: TERM the run's process group, then KILL it after 5 s. No pgid file means nothing to stop.
set -u

run_id=${1:-}
case "$run_id" in
	'' | . | .. | *[!A-Za-z0-9._-]*)
		echo "stop-agent.sh: bad run id: $run_id" >&2
		exit 2
		;;
esac
file=/tmp/pstack-runs/$run_id.pgid
[ -f "$file" ] || exit 0

pgid=$(cat "$file")
case "$pgid" in
	'' | *[!0-9]* | 0 | 1)
		rm -f "$file"
		exit 0
		;;
esac

if kill -TERM -"$pgid" 2>/dev/null; then
	waited=0
	while [ "$waited" -lt 5 ] && kill -0 -"$pgid" 2>/dev/null; do
		sleep 1
		waited=$((waited + 1))
	done
	kill -KILL -"$pgid" 2>/dev/null || true
fi
rm -f "$file"
exit 0
