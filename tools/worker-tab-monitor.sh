#!/bin/bash
# WORKER-TAB MONITOR — alarms when an enabled app has NO WORKER TAB.
#
# WHY THIS EXISTS (2026-08-12): the FB worker tab disappeared and NOTHING reported it. Every existing
# monitor measures OUTPUT — capture age, NEW reactors/hour, capture counts — so all three sat at "ok"
# (fb_NEW/hr=856, cap_age=0min) while Facebook had no tab at all. Output metrics cannot see a missing
# tab until yield decays, which takes an HOUR, and even then it reads as "LOW YIELD" rather than
# "the collector has nowhere to run".
#
# This watches the MECHANISM, not the yield: does each enabled self-drive app actually have a tab
# carrying its worker marker (#_w= / #_fbw= / #_igw=)? That is a structural fact, true or false in
# seconds, with no averaging window to hide behind.
#
# It escalates through notify_claude (the SAME path as every other monitor), which send-keys the
# alert into the running CLAUDE pane so the agent is interrupted and must act.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"
export CDP_PORT="${CfT_PORT:-9223}"
HB_DIR="${HB_DIR:-$DIR/.monitor-heartbeats}"
mkdir -p "$HB_DIR"
INTERVAL="${INTERVAL:-180}"        # 3 min — a missing tab is total loss for that app; find it fast
GRACE_TICKS="${GRACE_TICKS:-2}"    # tolerate one tick of churn (a restart/relaunch in flight)

say() { echo "[worker-tab-monitor $(date +%H:%M:%S)] $*"; }
shout() {
  say "$*"
  # Monitors are FOR CLAUDE: escalate straight into the running Claude window via notify-agent.sh
  # (send-keys). NOT the user — no display-message/status-bar flash (it vanishes and the user is not
  # who fixes a collector; Claude is). See the collection-monitor hole that cost 55h (Oct 2-4 2026).
  bash "$DIR/tools/notify-agent.sh" "WORKER TAB ALARM: $*" >/dev/null 2>&1 || true
}

source "$DIR/tools/lib-login-check.sh"   # login_record: where login health goes is the instance overlay's business

declare -A MISSING_STREAK
declare -A CHECKPOINT_STREAK

# ACCOUNT CHECKPOINT (2026-10-25): FB redirected dev-a's worker tab to facebook.com/checkpoint/<id>/ after a Chrome
# restart. The tab loses its marker, so this monitor shouted "WORKER TAB MISSING ... Relaunch the worker tab" every
# 3 min — the WRONG action: the account itself is blocked, only a human can clear it, and relaunching drives more
# automated traffic into a checkpointed account. Name the real condition and its action instead (still escalated).
checkpoint_url() {   # prints the first tab url that is an account checkpoint for this app, if any
  case "$1" in
    facebook)
      local f; f=$(echo "$TABS" | grep -m1 -E '^https://(www|web|m)\.facebook\.com/checkpoint/')
      # LOGGED OUT (2026-12-09, #543): FB had only the checkpoint check, so a logged-out FB would read as "ok" while
      # posts, reactions and DMs stop (Marketplace still works logged out). No `c_user` cookie = logged out, the same
      # presence-only check as IG's sessionid below (the value is never read).
      if [ -z "$f" ] && echo "$TABS" | grep -q '^https://www\.facebook\.com/' \
         && [ "$(node "$DIR/tools/cdp-has-cookie.mjs" facebook.com c_user 2>/dev/null)" = no ]; then
        f="LOGGED OUT (no FB c_user cookie): $(echo "$TABS" | grep -m1 '^https://www\.facebook\.com/')"
      fi
      echo "$f" ;;
    instagram)
      local u; u=$(echo "$TABS" | grep -m1 -E '^https://www\.instagram\.com/(challenge|accounts/suspended|auth_platform)/')
      # LOGGED OUT (2026-11-11, #212): after the lock-recovery page expired, IG dropped the session and the tab sat on
      # instagram.com/ (the login profile picker), the same url as a logged-in home, so it paged "WORKER TAB MISSING ...
      # Relaunch" every 3 min. No `sessionid` cookie = logged out: a human must log in (presence check, value never read).
      if [ -z "$u" ] && echo "$TABS" | grep -q '^https://www\.instagram\.com/' \
         && [ "$(node "$DIR/tools/cdp-has-cookie.mjs" instagram.com sessionid 2>/dev/null)" = no ]; then
        u="LOGGED OUT (no IG session cookie): $(echo "$TABS" | grep -m1 '^https://www\.instagram\.com/')"
      fi
      echo "$u" ;;
  esac
}

# Is this app's collector actually RUNNING somewhere? Diag marks are written by the collector itself
# from inside the page, so a fresh mark proves it has a live tab — regardless of whether that tab
# still carries the worker marker.
#
# NOTE this is the one place where liveness marks ARE the right signal: the question here is
# literally "does the collector have a tab to run in", not "is it producing data". Yield is answered
# by the other monitors; conflating the two is what made them blind to a missing tab in the first
# place.
collector_alive() {
  local app="$1" mins="${ALIVE_MIN:-3}"
  # USE THE SOURCE OF TRUTH: captured traffic in `r`, keyed by r.app — the same signal every other
  # monitor trusts. Diag marks were the first implementation and they are a trap: they are written
  # by the collector, are app-specific, and (measured) I misread their timestamps twice because the
  # DB stores UTC while the shell shows IDT (~3h offset — the exact trap in CLAUDE.md). Capture age
  # cannot be faked by a stale mark and needs no per-app table.
  #
  # THE WINDOW MUST BE SHORTER THAN THE OUTAGE WE ARE TRYING TO CATCH. At 10 minutes this returned
  # TRUE for a collector that had been dead 6 minutes — captures from before the death were still
  # inside the window — so the monitor reported "ok" during the exact outage it exists to catch.
  # A FALSE NEGATIVE is worse than the false positive it replaced: it is silence during a real
  # failure. 3 minutes is shorter than the 3-minute tick, so any tick that sees no capture at all
  # is genuine evidence, and GRACE_TICKS still absorbs a single unlucky sample.
  local n
  n=$(timeout 60 node "$DIR/tools/db.mjs" \
        "SELECT COUNT(*) FROM r WHERE app='${app}' AND id > (SELECT MAX(id)-20000 FROM r) \
           AND ts >= datetime('now','-${mins} minutes')" 2>/dev/null \
        | sed -n '3p' | tr -dc '0-9')
  [ -n "$n" ] && [ "$n" -gt 0 ] 2>/dev/null
}

# True if the app asked to sleep until its next round (worker:sleep, #355/18/1) and that time is still ahead; sets SLEEP_UNTIL_MS.
worker_sleeping() {
  SLEEP_UNTIL_MS=$(timeout 30 node "$DIR/tools/db.mjs" \
      "SELECT value FROM _meta WHERE key='worker_sleep_until:$1'" 2>/dev/null | sed -n '3p' | tr -dc '0-9')
  [ -n "$SLEEP_UNTIL_MS" ] && [ "$SLEEP_UNTIL_MS" -gt "$(( $(date +%s) * 1000 ))" ] 2>/dev/null
}

# True if the engine has an ACTIVE bot-wall cooldown for this tab marker (e.g. _w); sets WALL_UNTIL_MS.
wall_cooling() {
  WALL_UNTIL_MS=$(timeout 30 node "$DIR/tools/db.mjs" \
      "SELECT value FROM _meta WHERE key='bot_wall_cooldown:$1'" 2>/dev/null | sed -n '3p' | tr -dc '0-9')
  [ -n "$WALL_UNTIL_MS" ] && [ "$WALL_UNTIL_MS" -gt "$(( $(date +%s) * 1000 ))" ] 2>/dev/null
}

while true; do
  touch "$HB_DIR/workertabs"     # heartbeat FIRST — provable liveness even when probes fail

  # Which apps SHOULD have a worker tab: enabled, not user-disabled, autocollect on.
  # Read from the DB so this tracks the app set automatically instead of a hardcoded list.
  APPS=$(timeout 60 node "$DIR/tools/db.mjs" \
    "SELECT scraper_id FROM scraper WHERE enabled=1 AND COALESCE(user_disabled,0)=0" 2>/dev/null \
    | sed -n '3,$p' | awk '{print $1}' | grep -vE '^\(|^-|^$' || true)

  if [ -z "$APPS" ]; then
    say "no enabled apps (or DB unreachable) — nothing to check"
    sleep "$INTERVAL"; continue
  fi

  # Live tabs straight from CDP. Deliberately NOT filtered by host pattern: a tab redirected to a
  # captcha (validate.perfdrive.com) KEEPS its marker but LEAVES the app's host, and that is exactly
  # the case a host-filtered query cannot see (it is what made the engine relaunch-loop and multiply
  # stranded tabs).
  TABS=$(curl -s --max-time 15 "http://127.0.0.1:${CDP_PORT}/json" 2>/dev/null \
         | grep -o '"url": "[^"]*"' | sed 's/"url": "//;s/"$//' || true)
  if [ -z "$TABS" ]; then
    shout "CDP unreachable on port ${CDP_PORT} — Chrome down? Worker tabs UNVERIFIABLE."
    sleep "$INTERVAL"; continue
  fi

  PROBLEMS=""
  for app in $APPS; do
    case "$app" in
      facebook)  MARK='_fbw=' ;;
      instagram) MARK='_igw=' ;;
      yad2)      MARK='_w='   ;;
      # WhatsApp deliberately runs in a SEPARATE browser (chrome-wa), which this monitor does not
      # probe — the user asked that it not be launched alongside the collection browser. Alarming
      # on its absence here would be permanent noise about a browser we are not watching.
      whatsapp)  continue ;;
      *)         continue ;;   # app with no self-drive worker hash — nothing to check
    esac
    # NO ENABLED EFFORT WORKER ⇒ NO yad2 TAB IS EXPECTED (2026-11-17). yad2 is an effort-table app: the launcher
    # opens one #_w=<n> tab per enabled worker in yad2_collection_effort and none when all are disabled (dev-a
    # since #214 moved yad2 to dev-b). Only an explicit 0 skips: an unreadable DB still checks the tab.
    if [ "$app" = yad2 ]; then
      NW=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT COUNT(DISTINCT worker) FROM yad2_collection_effort WHERE enabled = 1 AND worker > 0" 2>/dev/null | head -1)
      if [ "$NW" = "0" ]; then
        MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
        say "yad2: no enabled effort worker — no worker tab expected"
        continue
      fi
    fi
    # AUTOCOLLECT OFF ⇒ NO TAB IS EXPECTED (2026-10-27). The extension opens a self-drive worker tab only
    # when <prefix>autocollect='1' (offscreen autoLaunchWorkerTabs), so with the flag at 0 a missing tab is
    # the configured state, not a fault — e.g. the #55 disk-emergency pause of IG/FB raw capture fired
    # "WORKER TAB MISSING" every tick. Logged (not escalated) so the pause stays visible in this pane.
    case "$app" in facebook) AC_KEY=fb_autocollect ;; instagram) AC_KEY=ig_autocollect ;; *) AC_KEY="${app}_autocollect" ;; esac
    AC=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT value FROM _meta WHERE key='$AC_KEY'" 2>/dev/null | head -1)
    if [ "$AC" = "0" ]; then
      MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
      say "$app: $AC_KEY=0 (autocollection paused) — no worker tab expected"
      continue
    fi
    # A MARKER-LESS TAB IS NOT NECESSARILY A MISSING WORKER (2026-08-12).
    # A self-drive collector navigates ITS OWN worker tab to permalinks (FB reaction/comment jobs),
    # and the marker fragment is STRIPPED by that navigation. The collector keeps running — verified:
    # react-goto/react-open/rp:click cycling every few seconds, fb_NEW/hr=856 — so alarming purely on
    # "no marker tab" is a FALSE POSITIVE, and an alarm that fires during correct operation trains
    # you to ignore it (the same trap documented for IG's stall window).
    #
    # So: marker present ⇒ fine. Marker absent ⇒ only a problem if the collector is ALSO not
    # producing diagnostic marks, i.e. it genuinely has nowhere to run.
    CP=$(checkpoint_url "$app")
    # A tab on the site with no checkpoint and no logout = the session works (recorded whether or not the tab still
    # carries its marker: the FB collector strips it on every permalink).
    case "$app" in
      facebook)  [ -z "$CP" ] && echo "$TABS" | grep -q '^https://www\.facebook\.com/' && login_record facebook ok "worker tab on facebook.com with its session" ;;
      instagram) [ -z "$CP" ] && echo "$TABS" | grep -q '^https://www\.instagram\.com/' && login_record instagram ok "worker tab on instagram.com with its session" ;;
    esac
    # A LOGGED-OUT session is a checkpoint even when the worker tab KEEPS its marker (11-11: after a Chrome restart the
    # IG worker tab relaunched with #_igw= into a logged-out session; the collector then idles on its own guard).
    # The same for a checkpoint (12-18): the collector reloads its own tab with the marker kept, so a checkpointed tab
    # carrying the marker went unrecorded and login health read OVERDUE instead of FAILING.
    if [[ "$CP" == "LOGGED OUT"* ]] || { [ -n "$CP" ] && echo "$TABS" | grep -q -- "$MARK"; }; then
      MISSING_STREAK[$app]=0
      CHECKPOINT_STREAK[$app]=$(( ${CHECKPOINT_STREAK[$app]:-0} + 1 ))
      # Recorded with login_record (the instance overlay decides where it goes); this pane keeps a note. A HUMAN must log in in that
      # tab; never relaunch the worker tab into a logged-out session.
      login_record "$app" fail "${CP:0:200} (x${CHECKPOINT_STREAK[$app]}): ${app} collection is down until a human logs in or clears it in that tab"
      say "note: ${app} logged out or checkpoint (x${CHECKPOINT_STREAK[$app]}) — recorded (login_record), waiting on a human"
    elif echo "$TABS" | grep -q -- "$MARK"; then
      MISSING_STREAK[$app]=0; CHECKPOINT_STREAK[$app]=0
    elif [ -n "$CP" ] && ! collector_alive "$app"; then
      MISSING_STREAK[$app]=0
      CHECKPOINT_STREAK[$app]=$(( ${CHECKPOINT_STREAK[$app]:-0} + 1 ))
      # Recorded with login_record. A HUMAN must clear it in that tab; never relaunch into a checkpointed account.
      login_record "$app" fail "account checkpoint: the ${app} tab is on ${CP:0:150} (x${CHECKPOINT_STREAK[$app]}); collection is down until a human clears it"
      say "note: ${app} account checkpoint (x${CHECKPOINT_STREAK[$app]}) — recorded (login_record), waiting on a human"
    elif wall_cooling "${MARK%=}"; then
      # The ENGINE closed this app's tabs on a bot wall and is backing off (bot_wall_cooldown:<marker>);
      # its watchdog relaunches at retry time. Absence during the back-off is designed, not an outage.
      # (2026-10-06: this alarmed "MISSING" 1 min into a 10-min yad2 cooldown.) If the tabs are still
      # missing AFTER the cooldown, the streak resumes from zero and alarms normally.
      MISSING_STREAK[$app]=0
      say "note: ${app} has no ${MARK} tab — engine bot-wall cooldown until $(date -d @$(( WALL_UNTIL_MS / 1000 )) +%H:%M:%S)"
    elif worker_sleeping "${MARK%=}"; then
      # The app closed its own tab until its next round (worker:sleep); the engine reopens it then.
      MISSING_STREAK[$app]=0
      say "note: ${app} has no ${MARK} tab — asleep until $(date -d @$(( SLEEP_UNTIL_MS / 1000 )) +%H:%M:%S)"
    elif collector_alive "$app"; then
      MISSING_STREAK[$app]=0
      say "note: ${app} has no ${MARK} tab, but its collector IS producing marks (worker tab navigated to a permalink — normal)"
    else
      MISSING_STREAK[$app]=$(( ${MISSING_STREAK[$app]:-0} + 1 ))
      # Only alarm after GRACE_TICKS so a relaunch in flight is not reported as an outage.
      if [ "${MISSING_STREAK[$app]}" -ge "$GRACE_TICKS" ]; then
        PROBLEMS="$PROBLEMS ${app}(no ${MARK} tab x${MISSING_STREAK[$app]})"
      fi
    fi
  done

  # LOGGED-OUT CHECK FOR THE SIGNED-IN APPS WITHOUT A WORKER-HASH CHECK ABOVE (12-15). FB and IG have their own
  # logout check in checkpoint_url; x, linkedin and youtube collect from a signed-in session too, but a dropped session
  # alerted nobody (seen after a 01:46Z Facebook logout, 12-15). Same presence-only test (the cookie value
  # is never read), only for apps that are enabled and not paused (their autocollect key = '0'). One line per app:
  # slug, cookie domain, session cookie name, autocollect key (the manifest's autocollectKey: linkedin's is li_autocollect,
  # so '<slug>_autocollect' missed it and a data-only linkedin with no session alerted every cycle).
  while read -r app cdom ccook ackey; do
    [ -z "$app" ] && continue
    echo "$APPS" | grep -qx "$app" || { CHECKPOINT_STREAK[$app]=0; continue; }
    AC=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT value FROM _meta WHERE key='${ackey:-${app}_autocollect}'" 2>/dev/null </dev/null | head -1)
    # An unreadable flag (empty: Chrome restarting during a build, db.mjs found no extension page) is not "collecting":
    # 12-16 10:50Z two data-only apps (x, linkedin) were recorded failing during a build although both apps are data-only (flag 0).
    { [ -z "$AC" ] || [ "$AC" = "0" ]; } && { CHECKPOINT_STREAK[$app]=0; continue; }
    if [ "$(node "$DIR/tools/cdp-has-cookie.mjs" "$cdom" "$ccook" 2>/dev/null </dev/null)" = no ]; then
      CHECKPOINT_STREAK[$app]=$(( ${CHECKPOINT_STREAK[$app]:-0} + 1 ))
      login_record "$app" fail "no ${cdom} ${ccook} cookie (x${CHECKPOINT_STREAK[$app]}): ${app} collection runs without its account until a human logs in in the collector's browser"
      say "note: ${app} logged out or checkpoint (x${CHECKPOINT_STREAK[$app]}) — recorded (login_record), waiting on a human"
    else
      CHECKPOINT_STREAK[$app]=0
      login_record "$app" ok "session cookie present while collecting"
    fi
  done <<'LOGINS'
x x.com auth_token x_autocollect
linkedin linkedin.com li_at li_autocollect
youtube youtube.com SAPISID youtube_autocollect
LOGINS

  # FB AUTOMATIC RE-LOGIN REPORT (#162/4/4/1, the maintainer 12-15): the facebook collector presses the remembered-account
  # button when logged out and records each step in _meta fb_relogin. Every change of its outcome reaches the agent,
  # who notes it on the task (time + outcome); 'failed' / 'no-button' mean a human is needed again.
  RL=$(timeout 30 node "$DIR/tools/db.mjs" -tA "SELECT json_extract(value,'\$.last_try') || ' ' || json_extract(value,'\$.outcome') || ' ' || COALESCE(json_extract(value,'\$.label'),'') || ' ' || COALESCE(json_extract(value,'\$.seen'),'') FROM _meta WHERE key='fb_relogin'" 2>/dev/null </dev/null | head -1)
  # The first tick only records the current state (an empty one too, so the very first re-login is reported).
  if [ -z "${RL_INIT:-}" ]; then RL_INIT=1; LAST_RELOGIN="$RL"
  elif [ -n "$RL" ] && [ "$RL" != "$LAST_RELOGIN" ]; then
    shout "FB RE-LOGIN: ${RL:0:200} — note it on #162/4/4/1 (time, outcome); failed / no-button = flag the maintainer with --human."
    LAST_RELOGIN="$RL"
  fi

  if [ -n "$PROBLEMS" ]; then
    shout "*** WORKER TAB MISSING ***$PROBLEMS — that app has NOWHERE to collect. Yield metrics will still look OK for up to an hour, so this is the only signal. Relaunch the worker tab."
  elif [ "$(printf '%s\n' "${CHECKPOINT_STREAK[@]}" | awk '$1>0' | wc -l)" -gt 0 ]; then
    # not "ok" while an account checkpoint / logout stands (11-11: the ok line followed the checkpoint alarm)
    say "no missing tabs; account checkpoint(s) standing:$(for a in "${!CHECKPOINT_STREAK[@]}"; do [ "${CHECKPOINT_STREAK[$a]}" -gt 0 ] && printf ' %s' "$a"; done)"
  else
    say "ok: $(echo $APPS | tr '\n' ' ')— all enabled apps have worker tabs"
  fi

  sleep "$INTERVAL"
done
