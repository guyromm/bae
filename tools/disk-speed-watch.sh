#!/usr/bin/env bash
# DISK SPEED WATCH: alarms when the volume holding the database would be FULL within ETA_ALERT_MIN minutes at the speed
# it is filling right now. A full disk makes Chrome drop the whole OPFS database.
#
# WHY (#1367): a query in another project's database wrote ~180 GB of temporary files in minutes; free space fell from
# 206 to 144 GB at up to 0.9 GB/s. backup-monitor.sh looks every 10 minutes and only at the level, so a disk can go
# from "fine" to full between two of its looks. This one reads the free space every INTERVAL s (one df call).
#
# The speed is the drop over the last WINDOW_S s. A drop below MIN_DROP_GB is ignored, so a small write on a big
# disk is quiet. It alarms again after REALERT_S while the disk keeps filling, or at once when free space has halved.
# A SHORT BURST IS NOT AN ALARM (12-24, its first hour): 14 GB of a query's temporary files in 50 s made it "full in 14
# min", and it stopped by itself seconds later. So above URGENT_MIN minutes left, the filling must go on for HOLD_S s
# and be going on still before it alarms (each look is still logged here). At or below URGENT_MIN it alarms at once.
# It only ALARMS: it stops nothing and deletes nothing. Worker: WORKERS[disk-speed-watch].
# Test: tools/test-disk-speed-watch.sh (AVAIL_CMD, NOTIFY_CMD and MAX_LOOPS exist for it).
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INTERVAL="${INTERVAL:-5}"; WINDOW_S="${WINDOW_S:-60}"; MIN_DROP_GB="${MIN_DROP_GB:-6}"
ETA_ALERT_MIN="${ETA_ALERT_MIN:-15}"; REALERT_S="${REALERT_S:-300}"; URGENT_MIN="${URGENT_MIN:-6}"; HOLD_S="${HOLD_S:-60}"; MAX_LOOPS="${MAX_LOOPS:-0}"
HB="${HB_FILE:-$DIR/.monitor-heartbeats/disk-speed-watch}"; mkdir -p "$(dirname "$HB")"
say() { echo "[disk-speed-watch $(date -u +%T)] $*"; }
avail_mb() { if [ -n "${AVAIL_CMD:-}" ]; then $AVAIL_CMD; else df -BM --output=avail "$DIR" 2>/dev/null | tail -1 | tr -dc '0-9'; fi; }
alarm() { if [ -n "${NOTIFY_CMD:-}" ]; then $NOTIFY_CMD "$1"; else bash "$DIR/tools/notify-agent.sh" "$1"; fi; }
# Who could be writing: database queries running now (ps shows their database, not their text) and the programs using
# the most CPU this second. Names only, never whole command lines.
suspects() {
  ps -eo pid=,args= 2>/dev/null | grep -E '^ *[0-9]+ postgres: ' | grep -E ' (SELECT|INSERT|UPDATE|DELETE|MERGE|COPY|CREATE|REFRESH|VACUUM|ALTER|REINDEX|CLUSTER|EXPLAIN|parallel worker)' | head -5 | cut -c1-90 | tr -s ' ' | tr '\n' ';'
  timeout 5 top -b -n2 -d1 2>/dev/null | awk '/^top -/{n++} n==2 && $1 ~ /^[0-9]+$/ && c<4 {printf " %s%% pid %s %s;", $9, $1, $12; c++}'
}

T=(); A=(); loops=0; last_alert=0; alert_mb=0; last_ok=0; since=-1
say "started (every ${INTERVAL}s; alarm when full within ${ETA_ALERT_MIN} min at the speed of the last ${WINDOW_S}s)"
while true; do
  touch "$HB"; now=$SECONDS; a=$(avail_mb)
  if [[ "$a" =~ ^[0-9]+$ ]]; then
    T+=("$now"); A+=("$a")
    while [ "${#T[@]}" -gt 2 ] && [ $(( now - T[0] )) -gt "$WINDOW_S" ]; do T=("${T[@]:1}"); A=("${A[@]:1}"); done
    # From the window's HIGHEST point: space freed earlier in the window must not hide a fast fill after it.
    hi=0; for i in "${!A[@]}"; do [ "${A[$i]}" -ge "${A[$hi]}" ] && hi=$i; done
    drop=$(( A[hi] - a )); dt=$(( now - T[hi] ))
    filling=0
    if [ "$dt" -gt 0 ] && [ "$drop" -ge $(( MIN_DROP_GB * 1024 )) ]; then
      eta=$(( a * dt / drop ))
      if [ "$eta" -le $(( ETA_ALERT_MIN * 60 )) ]; then
        filling=1; [ "$since" -lt 0 ] && since=$now
        # STILL filling? The window keeps showing a burst that has ended, so look at the last third of HOLD_S alone.
        k=$(( ${#T[@]} - 1 )); while [ "$k" -gt 0 ] && [ $(( now - T[k] )) -lt $(( (HOLD_S + 2) / 3 )) ]; do k=$(( k - 1 )); done
        rd=$(( A[k] - a )); rt=$(( now - T[k] )); still=0
        [ "$rd" -gt 0 ] && [ $(( a * rt / rd )) -le $(( ETA_ALERT_MIN * 60 )) ] && still=1
        if [ "$eta" -gt $(( URGENT_MIN * 60 )) ] && { [ $(( now - since )) -lt "$HOLD_S" ] || [ "$still" = 0 ]; }; then
          say "filling: $(( a / 1024 ))G free, full in about $(( eta / 60 )) min; alarm if it goes on for ${HOLD_S}s ($(( now - since ))s so far)"
        elif [ "$last_alert" = 0 ] || [ $(( now - last_alert )) -ge "$REALERT_S" ] || [ "$a" -le $(( alert_mb / 2 )) ]; then
          last_alert=$now; [ "$last_alert" = 0 ] && last_alert=1; alert_mb=$a
          m="*** DISK FILLING FAST *** $(( a / 1024 ))G free, $(( drop / 1024 ))G gone in ${dt}s: FULL IN ABOUT $(( eta / 60 )) min $(( eta % 60 )) s at this speed. A full disk evicts OPFS (= DB WIPE). Find the writer now; if it is another project's, tell resource-manager. Busiest: $(suspects)"
          say "$m"; alarm "$m"
        else say "still filling: $(( a / 1024 ))G free, full in about ${eta}s (alarmed $(( now - last_alert ))s ago)"; fi
      fi
    elif [ "$last_alert" != 0 ] && [ $(( now - last_alert )) -ge "$REALERT_S" ]; then
      say "stopped filling: $(( a / 1024 ))G free"; last_alert=0; alert_mb=0
    fi
    [ "$filling" = 0 ] && since=-1
    if [ "$last_ok" = 0 ] || [ $(( now - last_ok )) -ge 600 ]; then say "ok: $(( a / 1024 ))G free"; last_ok=$(( now > 0 ? now : 1 )); fi
  else say "could not read the free space"; fi
  loops=$(( loops + 1 )); [ "$MAX_LOOPS" -gt 0 ] && [ "$loops" -ge "$MAX_LOOPS" ] && exit 0
  sleep "$INTERVAL"
done
