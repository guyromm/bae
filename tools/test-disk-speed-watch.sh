#!/usr/bin/env bash
# Test for disk-speed-watch.sh with made-up free-space readings, one a second (nothing is written to the disk).
set -uo pipefail
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
run() { # name, wanted number of alarms, readings in GB...
  local n="$1" want="$2" d="$T/$1"; shift 2; mkdir -p "$d"; printf '%s\n' "$@" > "$d/r"; : > "$d/alarms"
  printf '#!/bin/bash\nv=$(head -1 %q); sed -i 1d %q; case $v in *[!0-9]*) echo "$v";; *) echo $(( v * 1024 ));; esac\n' "$d/r" "$d/r" > "$d/avail"
  printf '#!/bin/bash\necho "$1" >> %q\n' "$d/alarms" > "$d/notify"; chmod +x "$d/avail" "$d/notify"
  AVAIL_CMD="$d/avail" NOTIFY_CMD="$d/notify" HB_FILE="$d/hb" INTERVAL=1 HOLD_S=3 MAX_LOOPS=$# bash "$D/disk-speed-watch.sh" > "$d/out" 2>&1
  local got; got=$(wc -l < "$d/alarms")
  if [ "$got" = "$want" ] && [ -e "$d/hb" ]; then echo "ok   $n ($got alarms)"; else echo "FAIL $n: $got alarms, wanted $want"; cat "$d/out"; touch "$T/failed"; fi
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
wait; [ ! -e "$T/failed" ] && echo "all pass"
