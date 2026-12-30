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
# LAST LIMIT (#1367 part 2): with DISK_CLOSE_CHROME=1 in .env (off by default: it stops collection, so the owner of the
# host switches it on), the watcher closes Chrome cleanly when the disk would be full within CLOSE_MIN minutes and is
# still filling, or has CLOSE_GB left or less. A closed database is not evicted. It writes .disk-hold first, and
# tmux.sh refuses to start Chrome while that file holds (ext-health, p2p-heal and builds would bring it back at once).
# Chrome starts again when RESUME_GB are free and the disk hasn't been filling for RESUME_S. A backup that is running is
# not waited for: it fails and can be repeated. Without the setting it only ALARMS. It never deletes data.
# Worker: WORKERS[disk-speed-watch]. Test: tools/test-disk-speed-watch.sh (AVAIL_CMD, NOTIFY_CMD, CLOSE_CMD, OPEN_CMD
# and MAX_LOOPS exist for it).
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INTERVAL="${INTERVAL:-5}"; WINDOW_S="${WINDOW_S:-60}"; MIN_DROP_GB="${MIN_DROP_GB:-6}"
ETA_ALERT_MIN="${ETA_ALERT_MIN:-15}"; REALERT_S="${REALERT_S:-300}"; URGENT_MIN="${URGENT_MIN:-6}"; HOLD_S="${HOLD_S:-60}"; MAX_LOOPS="${MAX_LOOPS:-0}"
CLOSE_MIN="${CLOSE_MIN:-2}"; CLOSE_GB="${CLOSE_GB:-15}"; RESUME_GB="${RESUME_GB:-30}"; RESUME_S="${RESUME_S:-300}"; HOLD_FILE="${HOLD_FILE:-$DIR/.disk-hold}"
HB="${HB_FILE:-$DIR/.monitor-heartbeats/disk-speed-watch}"; mkdir -p "$(dirname "$HB")"
say() { echo "[disk-speed-watch $(date -u +%T)] $*"; }
avail_mb() { if [ -n "${AVAIL_CMD:-}" ]; then $AVAIL_CMD; else df -BM --output=avail "$DIR" 2>/dev/null | tail -1 | tr -dc '0-9'; fi; }
alarm() { if [ -n "${NOTIFY_CMD:-}" ]; then $NOTIFY_CMD "$1"; else bash "$DIR/tools/notify-agent.sh" "$1"; fi; }
close_allowed() { [ "${DISK_CLOSE_CHROME:-$(sed -n 's/^DISK_CLOSE_CHROME=//p' "$DIR/.env" 2>/dev/null | tail -1)}" = 1 ]; }
close_chrome() { if [ -n "${CLOSE_CMD:-}" ]; then $CLOSE_CMD; else ( cd "$DIR" && CHROME_IGNORE_BACKUP=1 timeout 150 bash -c 'source ./tmux.sh >/dev/null 2>&1; stop chrome' 2>&1 | tail -3 ); fi; }
open_chrome() { if [ -n "${OPEN_CMD:-}" ]; then $OPEN_CMD; else ( cd "$DIR" && timeout 150 bash -c 'source ./tmux.sh >/dev/null 2>&1; start chrome' 2>&1 | tail -3 ); fi; }
# The last limit: free MB, seconds until full (or -1). Close first, tell afterwards: telling takes seconds too.
last_limit() {
  local why="$(( $1 / 1024 ))G free"; [ "$2" -ge 0 ] && why="$why, full in about ${2}s"
  if ! close_allowed; then [ "$told_off" = 0 ] && { told_off=1; say "LAST LIMIT ($why): Chrome is NOT closed, DISK_CLOSE_CHROME is off"; }; return; fi
  : > "$HOLD_FILE"; closed=1; calm=-1
  say "LAST LIMIT ($why): closing Chrome"; say "$(close_chrome)"
  alarm "*** CHROME CLOSED: DISK ALMOST FULL *** $why. Chrome was closed so the database isn't evicted. COLLECTION IS STOPPED until ${RESUME_GB}G are free and the disk is calm for ${RESUME_S}s; then it starts by itself. Free space or stop the writer now. Never delete r backups. Busiest: $(suspects)"
  last_held=$SECONDS
}
# Who could be writing: database queries running now (ps shows their database, not their text) and the programs using
# the most CPU this second. Names only, never whole command lines.
suspects() {
  ps -eo pid=,args= 2>/dev/null | grep -E '^ *[0-9]+ postgres: ' | grep -E ' (SELECT|INSERT|UPDATE|DELETE|MERGE|COPY|CREATE|REFRESH|VACUUM|ALTER|REINDEX|CLUSTER|EXPLAIN|parallel worker)' | head -5 | cut -c1-90 | tr -s ' ' | tr '\n' ';'
  timeout 5 top -b -n2 -d1 2>/dev/null | awk '/^top -/{n++} n==2 && $1 ~ /^[0-9]+$/ && c<4 {printf " %s%% pid %s %s;", $9, $1, $12; c++}'
}

T=(); A=(); loops=0; last_alert=0; alert_mb=0; last_ok=0; since=-1; closed=0; calm=-1; told_off=0; last_held=0
[ -e "$HOLD_FILE" ] && { closed=1; say "Chrome is closed for the disk (from before this start)"; }
say "started (every ${INTERVAL}s; alarm when full within ${ETA_ALERT_MIN} min at the speed of the last ${WINDOW_S}s)"
while true; do
  touch "$HB"; now=$SECONDS; a=$(avail_mb)
  if [[ "$a" =~ ^[0-9]+$ ]]; then
    T+=("$now"); A+=("$a")
    while [ "${#T[@]}" -gt 2 ] && [ $(( now - T[0] )) -gt "$WINDOW_S" ]; do T=("${T[@]:1}"); A=("${A[@]:1}"); done
    # From the window's HIGHEST point: space freed earlier in the window must not hide a fast fill after it.
    hi=0; for i in "${!A[@]}"; do [ "${A[$i]}" -ge "${A[$hi]}" ] && hi=$i; done
    drop=$(( A[hi] - a )); dt=$(( now - T[hi] ))
    filling=0; eta=-1; still=0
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
    [ "$filling" = 0 ] && { since=-1; told_off=0; }
    if [ "$closed" = 0 ]; then
      if [ "$a" -le $(( CLOSE_GB * 1024 )) ] || { [ "$filling" = 1 ] && [ "$still" = 1 ] && [ "$eta" -le $(( CLOSE_MIN * 60 )) ]; }; then last_limit "$a" "$eta"; fi
    else
      touch "$HOLD_FILE"
      if [ "$filling" = 1 ] || [ "$a" -lt $(( RESUME_GB * 1024 )) ]; then calm=-1; elif [ "$calm" -lt 0 ]; then calm=$now; fi
      if [ "$calm" -ge 0 ] && [ $(( now - calm )) -ge "$RESUME_S" ]; then
        rm -f "$HOLD_FILE"; closed=0; say "calm again, $(( a / 1024 ))G free: starting Chrome"; say "$(open_chrome)"
        alarm "Chrome was started again after the full-disk stop: $(( a / 1024 ))G free. Check that capture is live (MAX(ts) on r)."
      elif [ $(( SECONDS - last_held )) -ge 1800 ]; then
        last_held=$SECONDS; alarm "*** CHROME STILL CLOSED *** $(( a / 1024 ))G free; it starts again at ${RESUME_GB}G when the disk is calm. COLLECTION IS STOPPED."
      fi
    fi
    if [ "$last_ok" = 0 ] || [ $(( now - last_ok )) -ge 600 ]; then say "ok: $(( a / 1024 ))G free"; last_ok=$(( now > 0 ? now : 1 )); fi
  else say "could not read the free space"; fi
  loops=$(( loops + 1 )); [ "$MAX_LOOPS" -gt 0 ] && [ "$loops" -ge "$MAX_LOOPS" ] && exit 0
  sleep "$INTERVAL"
done
