#!/usr/bin/env bash
# Test for disk-speed-watch.sh with made-up free-space readings, one a second (nothing is written to the disk).
set -uo pipefail
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
run() { # name, wanted number of alarms, readings in GB...
  local n="$1" want="$2" d="$T/$1"; shift 2; mkdir -p "$d"; printf '%s\n' "$@" > "$d/r"; : > "$d/alarms"
  printf '#!/bin/bash\nv=$(head -1 %q); sed -i 1d %q; case $v in *[!0-9]*) echo "$v";; *) echo $(( v * 1024 ));; esac\n' "$d/r" "$d/r" > "$d/avail"
  printf '#!/bin/bash\necho "$1" >> %q\n' "$d/alarms" > "$d/notify"; chmod +x "$d/avail" "$d/notify"
  printf '#!/bin/bash\necho closed >> %q\n' "$d/chrome" > "$d/close"; printf '#!/bin/bash\necho opened >> %q\n' "$d/chrome" > "$d/open"; chmod +x "$d/close" "$d/open"
  DISK_CLOSE_CHROME="${CLOSE:-0}" HOLD_FILE="$d/hold" CLOSE_CMD="$d/close" OPEN_CMD="$d/open" RESUME_S=2 CLOSE_MIN="${CMIN:-0}" CLOSE_GB=15 RESUME_GB=30 \
  AVAIL_CMD="$d/avail" NOTIFY_CMD="$d/notify" HB_FILE="$d/hb" INTERVAL=1 HOLD_S=3 MAX_LOOPS=$# bash "$D/disk-speed-watch.sh" > "$d/out" 2>&1
  local got; got=$(wc -l < "$d/alarms")
  local did; did=$(cat "$d/chrome" 2>/dev/null | tr '\n' ' '); did="${did% }"; [ -e "$d/hold" ] && did="$did+hold"
  if [ "$got" = "$want" ] && [ -e "$d/hb" ] && [ "$did" = "${DID:-}" ]; then echo "ok   $n ($got alarms)"; else echo "FAIL $n: $got alarms, wanted $want; chrome: '$did', wanted '${DID:-}'"; cat "$d/out"; touch "$T/failed"; fi
}
run steady 0        206 206 206 206 206 206 &
run small-write 0   206 205 204 203 202 201 &
run big-but-slow 0  3000 2997 2994 2991 2988 2985 &
run fast-fill 1     206 203 200 197 194 191 &
run halved-again 2  100 90 80 60 44 40 &
run freed-then-fill 1 100 200 197 194 191 188 &
run short-burst 0   3000 2993 2986 2986 2986 2986 2986 2986 &
run slower-fill 1   3000 2993 2986 2979 2972 2965 2958 2951 &
run unreadable 0    206 x 206 206 &
# The last limit (#1367): alarms = filling + closed + started again.
CLOSE=0 CMIN=2 run limit-but-off 1      206 190 175 160 150 140 &
CLOSE=1 CMIN=2 DID='closed+hold' run closes-on-speed 2 206 180 150 120 119 119 &
CLOSE=1 CMIN=0 DID='closed+hold' run closes-on-level 1 15 15 15 15 &
CLOSE=1 CMIN=0 DID='closed opened' run opens-again 2 15 14 40 40 40 40 40 &
CLOSE=1 CMIN=0 DID='closed+hold' run too-little-to-open 1 15 14 29 29 29 29 29 &
CLOSE=1 CMIN=2 run steady-stays-open 0  40 40 40 40 40 &
# tmux.sh must refuse Chrome while the hold is fresh or space is short, and not because of an old file on a free disk.
( cd "$D/.." && h="$T/h1" && ok=1
  chk() { DISK_HOLD_FILE="$h" DISK_HOLD_AVAIL_GB="$1" bash -c 'source ./tmux.sh >/dev/null 2>&1; _disk_hold chrome' >/dev/null 2>&1; [ $? = "$2" ] || { ok=0; echo "FAIL hold: avail $1, wanted $2"; }; }
  chk 5 1; : > "$h"; chk 100 0; touch -d '1 hour ago' "$h"; chk 5 0; chk 100 1
  [ "$ok" = 1 ] && echo "ok   tmux-hold" || touch "$T/failed" ) &
wait; [ ! -e "$T/failed" ] && echo "all pass"
