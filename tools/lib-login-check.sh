# lib-login-check.sh: sourced by the workers that see an outside login in REAL use (worker-tab-monitor: the collection
# sessions; lib-rclone-auth: the backup workers' storage login). They call login_record with what that use showed; no
# synthetic probes (the session checks read cookie PRESENCE and tab urls; values are never read).
#
# WHERE A RECORD GOES IS THE INSTANCE'S BUSINESS: an instance that reports login health somewhere provides
# overlay/lib-login-check.sh (its private, git-ignored overlay; see tmux.sh) defining login_record, and it is sourced
# below. Without one, login_record only prints the change of state to the worker's own log.
#   usage: login_record <login> ok|fail <detail> [every]   -> always returns 0 (a reporting outage never stops a worker)
login_record() {
  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/scraper-engine/login-check" name="$1" st="$2" prev=""
  mkdir -p "$dir"; [ -f "$dir/$name.local" ] && read -r prev < "$dir/$name.local"
  [ "$prev" = "$st" ] && return 0
  echo "$st" > "$dir/$name.local"
  echo "[login-check $(date +%H:%M:%S)] $name: $st — ${3:0:200}"
  return 0
}
_lc_overlay="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/overlay/lib-login-check.sh"
[ -f "$_lc_overlay" ] && source "$_lc_overlay"
unset _lc_overlay
