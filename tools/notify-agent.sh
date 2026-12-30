#!/bin/bash
# notify-agent.sh "<message>" — ESCALATE TO THE AGENT, NOT THE HUMAN.
#
# WHY THIS EXISTS (2026-07-29): the monitors escalated with `tmux display-message`, which flashes in
# the USER's status bar and vanishes. That is backwards. The user is not the one who fixes a dead
# collector — the AGENT is. During a 3.5-HOUR capture outage the monitors correctly printed
# "COLLECTION PRESUMED DOWN" into their own panes, and nothing woke the agent, so nothing acted on it.
# A monitor whose alarm reaches no one who can ACT is decoration.
#
# This types the alert straight into the Claude pane as a prompt, so the agent is interrupted and MUST
# respond. The pane is found by its `claude` process (see FINDING THE AGENT PANE below), never by index or title.
#
# The send-keys pattern needs sleeps between the text and the Enter keypresses or Claude Code does not
# register the submit (see the user's global CLAUDE.md).
set -uo pipefail
MSG="${1:-collection alert}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Find the Claude pane: the one whose current command is `bash` but whose TITLE is not a worker name.
# Claude Code sets a descriptive pane title (e.g. "⠐ Debug reactions collection…"), never a bare
# worker name, so exclude the known worker titles and `dev-a`/`chrome`.
# Find the Claude pane by its WINDOW: tmux.sh puts Claude in its own window, and Claude Code sets a
# descriptive pane title. Worker panes all live in the shared `dev`/index-0 window and are titled with
# their worker name. Matching on "a bash pane that is not a known worker" BROKE the moment a new worker
# pane appeared (it grabbed the new reactions-monitor pane instead of Claude). So: prefer an explicit
# AGENT_PANE, else the pane whose title contains no known worker name AND is alone in its window.
# FINDING THE AGENT PANE — EVERY PATH REQUIRES A LIVE `claude` PROCESS IN THE PANE (2026-12-15, #65).
# 12-15: the agent had cd'd into apps/facebook, so the exact "cwd == repo" match below failed, and the old title
# fallback typed the alerts into pane 2.0, a plain shell with no claude in it (the maintainer saw them land there).
# A guessed pane is worse than none, so no step may pick a pane without a claude process any more:
#   1) AGENT_PANE (explicit);
#   2) the pane pinned in .agent-pane (written by the agent or by the last good lookup), while it still runs claude;
#   3) a claude process whose cwd is this repo OR ANY DIRECTORY UNDER IT;
#   4) any claude process in this session, if there is exactly one.
# Every successful lookup re-pins .agent-pane. Nothing found: the alert goes to .monitor-heartbeats/undelivered.log
# and stderr, never to a guessed pane.
PIN="$DIR/.agent-pane"
UNDELIVERED="$DIR/.monitor-heartbeats/undelivered.log"
PROCS="$(ps -e -o pid=,ppid=,comm= 2>/dev/null)"
# pane_claude_pids PANE_ROOT_PID: the pids of `claude` processes under that pane's root process
pane_claude_pids() {
  local kids="$1" all="$1" k
  while [ -n "$kids" ]; do
    kids="$(awk -v set=" $kids " 'index(set, " " $2 " ") {print $1}' <<<"$PROCS" | tr '\n' ' ')"
    all="$all $kids"
  done
  for k in $all; do [ "$(awk -v p="$k" '$1==p {print $3}' <<<"$PROCS")" = claude ] && echo "$k"; done
}
# claude_panes SESSION MODE: pane ids in the session with a claude process; MODE=repo keeps those whose claude cwd is
# the repo or under it, MODE=any keeps all.
claude_panes() {
  tmux list-panes -s -t "$1" -F '#{pane_id} #{pane_pid}' 2>/dev/null | while read -r pid0 root; do
    for k in $(pane_claude_pids "$root"); do
      if [ "$2" = any ]; then echo "$pid0"; break; fi
      cwd="$(readlink "/proc/$k/cwd" 2>/dev/null)"
      case "$cwd" in "$DIR"|"$DIR"/*) echo "$pid0"; break ;; esac
    done
  done
}
pane_has_claude() {   # PANE SESSION
  local root; root="$(tmux list-panes -s -t "$2" -F '#{pane_id} #{pane_pid}' 2>/dev/null | awk -v p="$1" '$1==p {print $2}')"
  [ -n "$root" ] && [ -n "$(pane_claude_pids "$root")" ]
}
find_claude_pane() {
  # SCOPE EVERY LOOKUP TO **THIS SESSION** (2026-08-02): `-a` once typed this project's alarms into an unrelated
  # session's agent. Never use `-a` here.
  local SESS p n
  SESS="$(tmux display-message -p '#{session_name}' 2>/dev/null)"
  [ -z "$SESS" ] && return
  p="$(cat "$PIN" 2>/dev/null)"
  if [ -n "$p" ] && pane_has_claude "$p" "$SESS"; then echo "$p"; return; fi
  p="$(claude_panes "$SESS" repo | head -1)"
  [ -n "$p" ] && { echo "$p"; return; }
  p="$(claude_panes "$SESS" any | sort -u)"; n=$(echo "$p" | grep -c .)
  [ "$n" = 1 ] && { echo "$p"; return; }
}

PANE="${AGENT_PANE:-$(find_claude_pane)}"

# NO HARDCODED PANE FALLBACK. This used to fall back to a literal `%6`, which is a SERVER-WIDE id:
# once panes are recreated (or another session claims that id) the fallback types this project's
# alerts into an arbitrary pane — possibly another user's agent. If we cannot identify the pane in
# THIS session, print to stderr and exit non-zero. A visible un-delivered alert is strictly better
# than one delivered to the wrong conversation.
if [ -z "$PANE" ]; then
  echo "[notify-agent $(date +%H:%M:%S)] NO AGENT PANE in this session — not sending. MSG: $MSG" >&2
  mkdir -p "$(dirname "$UNDELIVERED")"; echo "$(date -u +%FT%TZ) $MSG" >> "$UNDELIVERED"
  exit 1
fi

# BELT AND BRACES: verify the chosen pane really is in THIS session before typing into it. Cheap, and
# it catches an AGENT_PANE override that points somewhere else.
SESS="$(tmux display-message -p '#{session_name}' 2>/dev/null)"
if [ -n "$SESS" ] && ! tmux list-panes -s -t "$SESS" -F '#{pane_id}' 2>/dev/null | grep -qx -- "$PANE"; then
  echo "[notify-agent $(date +%H:%M:%S)] REFUSING: pane $PANE is not in session '$SESS'. MSG: $MSG" >&2
  exit 1
fi

# ALARMS NOBODY GOT (#65, 12-30): after a restart two alarms went to undelivered.log while no agent ran, and nothing ever
# read that file. The next alert that finds the agent carries them along, once: the lines move to undelivered-told.log
# first (mv is atomic, so two alerts at the same moment can't both send them) and come back if the typing fails.
TOLD="$DIR/.monitor-heartbeats/undelivered-told.log"; TAKEN="$UNDELIVERED.$$"
if [ -s "$UNDELIVERED" ] && mv "$UNDELIVERED" "$TAKEN" 2>/dev/null; then
  n=$(grep -c . "$TAKEN"); MSG="$MSG [MISSED while no agent ran: $n alert(s), newest last, all in $TOLD: $(tail -n 3 "$TAKEN" | cut -c1-160 | tr '\n' '|')]"
fi

# Type the alert, then Enter twice with sleeps (Claude Code needs the pause to register the submit).
if tmux send-keys -t "$PANE" "$MSG" 2>/dev/null && sleep 0.6 \
  && tmux send-keys -t "$PANE" Enter 2>/dev/null && sleep 0.6 \
  && tmux send-keys -t "$PANE" Enter 2>/dev/null; then to="$TOLD"; else to="$UNDELIVERED"; fi
[ -e "$TAKEN" ] && cat "$TAKEN" >> "$to" && rm -f "$TAKEN"
echo "$PANE" > "$PIN" 2>/dev/null   # re-pin: the next lookup checks this pane first
echo "[notify-agent $(date +%H:%M:%S)] -> $SESS:$PANE :: $MSG"
