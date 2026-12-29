#!/bin/bash
# proxy-down-told.sh: when is a dead capture reported, and when only logged?
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; T=$(mktemp -d); export PROXY_DOWN_SEEN="$T/seen"; bad=0
DOWN="*** PROXY DOWN *** http://x unreachable"
t() { bash "$D/proxy-down-told.sh" "$3" "$4"; local r=$?; [ "$r" = "$2" ] && echo "ok   $1" || { echo "FAIL $1 (exit $r, expected $2)"; bad=1; }; }
t "first report of an outage"                 1 20.4 "$DOWN"
t "same outage a moment later: log only"      0 25.1 "$DOWN"
t "capture dead but the proxy answers"        1 26   "proxy http://x OK"
t "no proxy configured"                       1 26   "proxy: none"
t "age unreadable"                            1 ""   "$DOWN"
touch -d '61 minutes ago' "$PROXY_DOWN_SEEN"
t "same outage after an hour: again"          1 90   "$DOWN"
t "and quiet again after it"                  0 95   "$DOWN"
touch -d '30 minutes ago' "$PROXY_DOWN_SEEN"
t "a new outage 30 min after the last report" 1 21   "$DOWN"
rm -f "$T/seen"; rmdir "$T"; exit $bad
