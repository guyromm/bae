# lib-login-check.sh: sourced by the workers that see an outside login in REAL use (worker-tab-monitor: the collection
# sessions; lib-rclone-auth: the backup workers' Storage Box login).
#
# LOGIN HEALTH IS CENTRAL (guy 12-15, #65/30, board #11370 + #11378): every outside login is recorded with
# `board login-check`, and the BOARD alerts once when one fails, goes unchecked for twice its period, or nears expiry.
# So these workers no longer send their own login alerts; they record what their real use showed. No synthetic probes:
# nothing here logs in just to test (the session checks read cookie PRESENCE and tab urls; values are never read).
# Logins to our own services (crosspost, classifier, auth...) are reported by their issuers, never from here.
#
# A record goes out on a change of state and at least every LOGIN_RECORD_S (default 50 min) while it holds, with
# --every "1 hour", so a dead worker shows up on the board as overdue. Names are per host: <host>-<login>.
#   usage: login_record <login> ok|fail <detail> [every]   -> always returns 0 (a board outage never stops a worker)
LOGIN_RECORD_S="${LOGIN_RECORD_S:-3000}"
login_record() {
  local name; name="$(hostname -s)-$1"
  local st="$2" detail="$3" every="${4:-1 hour}" dir="${XDG_CACHE_HOME:-$HOME/.cache}/scraper-engine/login-check"
  local now prev="" at=0 root
  now=$(date +%s); mkdir -p "$dir"
  [ -f "$dir/$name" ] && read -r prev at < "$dir/$name"
  [ "$prev" = "$st" ] && [ $(( now - ${at:-0} )) -lt "$LOGIN_RECORD_S" ] && return 0
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  # The board client's home: the project's .board/ when it exists (caladan: another agent owns ~/.board), else ~/.board.
  if BOARD_HOME="${BOARD_HOME:-$([ -d "$root/.board" ] && echo "$root/.board" || echo "$HOME/.board")}" \
     timeout 30 "$(command -v board || echo "$HOME/.local/bin/board")" login-check "$name" "--$st" -m "${detail:0:300}" --every "$every" >/dev/null 2>&1 </dev/null; then
    echo "$st $now" > "$dir/$name"
  else
    echo "[login-check $(date +%H:%M:%S)] $name --$st not recorded (board unreachable); the next pass retries"
  fi
  return 0
}
