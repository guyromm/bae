#!/bin/bash
# Test of notify-agent.sh's missed alarms (#65), with a made-up tmux: bash tools/test-notify-agent.sh
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT; D="$(cd "$(dirname "$0")" && pwd)"; bad=0
mkdir -p "$T/repo/tools" "$T/repo/.monitor-heartbeats" "$T/bin"; cp "$D/notify-agent.sh" "$T/repo/tools/"; H="$T/repo/.monitor-heartbeats"
cat > "$T/bin/tmux" <<F
#!/bin/bash
case "\$1" in
  display-message) echo s ;;
  list-panes) echo "%1" ;;
  send-keys) [ -e "$T/broken" ] && exit 1; [ "\$4" = Enter ] || echo "\$4" >> "$T/typed" ;;
esac
F
chmod +x "$T/bin/tmux"; export PATH="$T/bin:$PATH"
ok() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: '$1', wanted '$2'"; bad=1; fi; }
go() { AGENT_PANE="$1" bash "$T/repo/tools/notify-agent.sh" "$2" >/dev/null 2>&1; }
go "" one; go "" two; ok "$(grep -c . "$H/undelivered.log")" 2 "no agent: both kept"
touch "$T/broken"; go %1 three; ok "$(grep -c . "$H/undelivered.log")" 2 "typing failed: still kept"; rm "$T/broken"
go %1 four; ok "$(grep -c 'four .*MISSED.*2 alert(s).* one|.* two|' "$T/typed")" 1 "the next alert carries both"
ok "$(ls "$H" | tr '\n' ' ')" "undelivered-told.log " "moved to the told file, nothing left over"
go %1 five; ok "$(tail -1 "$T/typed")" five "told once only"
exit $bad
