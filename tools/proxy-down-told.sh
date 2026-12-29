#!/bin/bash
# A KNOWN PROXY OUTAGE IS REPORTED HOURLY, NOT EVERY FEW MINUTES (2026-12-29, #1606). While the proxy host was down,
# collection-monitor and collection-alarm each typed the same CAPTURE DEAD line into the agent's window every 5-10 min, 11
# times in 50 minutes, and nothing on this side can fix it. Usage: proxy-down-told.sh <minutes without a capture> <cause line>.
# Exit 0 = this outage was reported less than an hour ago (by either monitor): log it only. Exit 1 = report it now; the time
# is kept. Any other cause (the proxy answers, no proxy set), an unreadable age or a NEW outage always reports: the mark
# only counts if it was made after the last capture, so nothing has to clear it when capture comes back.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SEEN="${PROXY_DOWN_SEEN:-$DIR/.proxy-down-alerted}"
[[ "${2:-}" == *"PROXY DOWN"* && "${1:-}" =~ ^[0-9]+(\.[0-9]+)?$ ]] || exit 1
now=$(date +%s); seen=$(stat -c %Y "$SEEN" 2>/dev/null || echo 0); began=$(( now - ${1%.*} * 60 ))
[ "$seen" -gt "$began" ] && [ $(( now - seen )) -lt 3600 ] && exit 0
touch "$SEEN"; exit 1
