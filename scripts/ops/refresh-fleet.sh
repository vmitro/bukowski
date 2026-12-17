#!/usr/bin/env bash
# Restart every bukowski instance in tmux that runs older code than the checkout.
#
# A running bukowski holds its code in memory: a commit (or a branch switch) in
# the checkout behind the global `bukowski` link is not live until the instance
# restarts. This walks the tmux panes, finds each bukowski process, and calls it
# stale when it started before the newest change to the checkout's code. A stale
# instance is restarted in its own pane with its own command line, flags and
# BUKOWSKI_* environment, but restoring the session it actually persists to:
#
#   The launch argument is not trusted. `--restore blcad` may have loaded an older
#   file, `:w other` / `:rename-session` may have renamed it at runtime, and a bare
#   `bukowski` started 'Main'. scripts/ops/fleet-session.js finds the file instead:
#   the one stamped with this instance's pid (`writer`), or, from code that does
#   not stamp, the one whose agents match the live processes' sessions (claude's
#   ~/.claude/sessions registry, codex's open rollout, the cmdline resume id).
#   The restart passes `--restore <that id>` — an id, never a name, because a name
#   match picks the newest file of that name, which may belong to another instance.
#   No match (nothing saved yet) keeps the original launch arguments.
#
#   Instances from before bug-45 saved whatever session id they scraped or
#   guessed, so their file can name another pane's conversation. After the old
#   instance exits, each agent's id in the file is set to the session its
#   process was really running, then the instance is started again.
#
# Restart = remain-on-exit on, SIGTERM (the engine saves synchronously on it),
# wait for the exit, `respawn-pane -k` with the rebuilt command, restore the
# option. One instance at a time; the next waits until the new one is listening.
#
# SAFE BY DEFAULT: dry-run unless --go. Never touches the instance this script runs
# under (killing it would kill the script) — restart that one by hand. Never kills
# anything that is not a bukowski multi.js process. Drain FIPA and warn the fleet
# before --go: a restart drops every agent's in-flight turn.
#
# Usage:
#   refresh-fleet.sh               # dry-run over the current tmux session
#   refresh-fleet.sh -a            # dry-run over every tmux session
#   refresh-fleet.sh --go          # restart the stale ones
#   refresh-fleet.sh --go --all-instances   # restart even up-to-date ones
#   refresh-fleet.sh --go 0:8 0:3  # only these panes (session:window[.pane])
#   refresh-fleet.sh --go --accept-suspect  # restart despite SUSPECT agent ids
set -uo pipefail

GO=0 ALL_SESSIONS=0 FORCE=0 ACCEPT_SUSPECT=0
ONLY=()
for a in "$@"; do
  case "$a" in
    --go) GO=1 ;;
    -a|--all-sessions) ALL_SESSIONS=1 ;;
    --all-instances) FORCE=1 ;;
    --accept-suspect) ACCEPT_SUSPECT=1 ;;
    -h|--help) sed -n '2,42p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $a" >&2; exit 2 ;;
    *) ONLY+=("$a") ;;
  esac
done

command -v tmux >/dev/null || { echo "tmux not found" >&2; exit 1; }
BIN="$(command -v bukowski)" || { echo "bukowski not on PATH" >&2; exit 1; }
ENTRY="$(readlink -f "$BIN")"                 # …/bukowski/multi.js
REPO="$(dirname "$ENTRY")"
SESSION_DIR="$HOME/.config/bukowski/sessions"   # fixed in src/core/Session.js
HELPER="$(dirname "$(readlink -f "$0")")/fleet-session.js"

# Newest change to the code the instances load: tracked JS/JSON outside tests,
# docs and scripts, uncommitted edits included (mtime, not commit time).
CODE_MTIME="$(cd "$REPO" && git ls-files -z -- '*.js' '*.cjs' '*.mjs' '*.json' \
  ':!:test/**' ':!:tests/**' ':!:docs/**' ':!:scripts/**' \
  | xargs -0 stat -c %Y 2>/dev/null | sort -n | tail -1)"
[ -n "$CODE_MTIME" ] || { echo "cannot read code mtime in $REPO" >&2; exit 1; }
echo "code: $REPO @ $(git -C "$REPO" rev-parse --abbrev-ref HEAD) $(git -C "$REPO" rev-parse --short HEAD), newest change $(date -d "@$CODE_MTIME" '+%F %T')"

# The bukowski instance this script runs under, if any (never restarted here).
SELF_INSTANCE=""
p=$$
while [ "$p" -gt 1 ]; do
  if tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q "$ENTRY\|/bin/bukowski "; then SELF_INSTANCE=$p; fi
  p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
  [ -n "$p" ] || break
done

is_bukowski() {   # $1 = pid: a bukowski multi.js main process?
  local c; c="$(tr '\0' '\n' < "/proc/$1/cmdline" 2>/dev/null)" || return 1
  [ "$(sed -n 1p <<<"$c")" = node ] || [[ "$(sed -n 1p <<<"$c")" == */node ]] || return 1
  local s; s="$(sed -n 2p <<<"$c")"
  [ "$(readlink -f "$s" 2>/dev/null)" = "$ENTRY" ]
}

find_instance() {   # $1 = pane pid → bukowski pid in the pane (itself or a descendant)
  local q=("$1") x
  while [ ${#q[@]} -gt 0 ]; do
    x="${q[0]}"; q=("${q[@]:1}")
    if is_bukowski "$x"; then echo "$x"; return 0; fi
    q+=($(pgrep -P "$x"))
  done
  return 1
}

probe() {   # $1 = instance pid → "<id>\t<name>\t<via>\t<ageSec>" (empty if none), live JSON, suspects
  node "$HELPER" probe "$1" | node -e '
    const p = JSON.parse(require("fs").readFileSync(0, "utf8"));
    console.log(p.id ? [p.id, p.name, p.via, p.ageSec].join("\t") : "");
    console.log(JSON.stringify(p.live));
    console.log((p.suspect || []).join(", "));'
}

rebuild_args() {   # $1 = pid, $2 = session id or "" → argv after the script, one per line
  local skip=0 a
  tr '\0' '\n' < "/proc/$1/cmdline" | tail -n +3 | while IFS= read -r a; do
    if [ "$skip" = 1 ]; then skip=0; [[ "$a" == -* ]] || continue; fi
    if [ -n "$2" ]; then
      case "$a" in
        --restore|--resume|-r|--session|-s) skip=1; continue ;;
      esac
    fi
    printf '%s\n' "$a"
  done
  [ -n "$2" ] && printf '%s\n%s\n' --restore "$2"
}

instance_env() {   # $1 = pid → its BUKOWSKI_* environment, shell-quoted
  tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | grep -E '^BUKOWSKI_[A-Z0-9_]*=' \
    | grep -vE '^BUKOWSKI_(AGENT_ID|MCP_SOCKET|SOCKET)=' | while IFS= read -r kv; do printf '%q ' "$kv"; done
}

wanted() {
  [ ${#ONLY[@]} -eq 0 ] && return 0
  local n; for n in "${ONLY[@]}"; do [[ "$1" == "$n" || "$1" == "$n".* ]] && return 0; done
  return 1
}

if [ "$ALL_SESSIONS" = 1 ] || [ -z "${TMUX:-}" ]; then scope=(-a); else scope=(-s); fi
mapfile -t PANES < <(tmux list-panes "${scope[@]}" -F '#{session_name}:#{window_index}.#{pane_index} #{pane_id} #{pane_pid}')

now="$(date +%s)" stale=0 fresh=0 done_=0 failed=0
for row in "${PANES[@]}"; do
  read -r target paneid panepid <<<"$row"
  wanted "$target" || continue
  pid="$(find_instance "$panepid")" || continue
  started=$(( now - $(ps -o etimes= -p "$pid" | tr -d ' ') ))
  cwd="$(readlink -f "/proc/$pid/cwd")"
  { IFS= read -r found; IFS= read -r livejson; IFS= read -r suspect; } < <(probe "$pid")
  IFS=$'\t' read -r sid sname via age <<<"$found"
  mapfile -t argv < <(rebuild_args "$pid" "$sid")
  envs="$(instance_env "$pid")"
  cmd="cd $(printf '%q' "$cwd") && exec env ${envs}$(printf '%q' "$BIN")$(printf ' %q' "${argv[@]}")"
  launch="$(tr '\0' ' ' < "/proc/$pid/cmdline" | cut -d' ' -f3-)"
  state=stale; [ "$started" -ge "$CODE_MTIME" ] && state=current
  [ "$FORCE" = 1 ] && [ "$state" = current ] && state=forced

  printf '\n%-8s %s pid=%s started %s\n' "$state" "$target" "$pid" "$(date -d "@$started" '+%F %T')"
  printf '  launched: %s\n' "$launch"
  if [ -n "$sid" ]; then
    printf '  session:  %s "%s" (matched by %s, written %ss ago)\n' "$sid" "$sname" "$via" "$age"
    printf '  live:     %s\n' "$livejson"
    [ "$GO" = 1 ] || node "$HELPER" patch "$SESSION_DIR/$sid.json" "$livejson" --dry
    if [ -n "$suspect" ]; then
      printf '  SUSPECT:  %s — restore would resume a conversation that is not this instance'"'"'s\n' "$suspect"
      if [ "$ACCEPT_SUSPECT" != 1 ]; then echo "  SKIP: fix those ids by hand, or pass --accept-suspect"; stale=$((stale+1)); continue; fi
    fi
    # Autosave runs every 30s; an old file means this is not the live session.
    [ "$age" -le 300 ] || { echo "  SKIP: matched session not autosaved for ${age}s — not its live file?"; stale=$((stale+1)); continue; }
  else printf '  session:  none saved for its agents; keeping launch args\n'; fi
  printf '  restart:  %s\n' "$cmd"

  if [ "$state" = current ]; then fresh=$((fresh+1)); continue; fi
  stale=$((stale+1))
  if [ -n "$SELF_INSTANCE" ] && [ "$pid" = "$SELF_INSTANCE" ]; then
    echo "  SKIP: this script runs inside it — restart it by hand"; continue
  fi
  [ "$GO" = 1 ] || continue

  before="$( [ -n "$sid" ] && stat -c %Y "$SESSION_DIR/$sid.json" 2>/dev/null || echo 0)"
  roe="$(tmux show-options -p -t "$paneid" -v remain-on-exit 2>/dev/null)"
  tmux set-option -p -t "$paneid" remain-on-exit on
  kill -TERM "$pid"
  for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  if kill -0 "$pid" 2>/dev/null; then
    echo "  FAIL: pid $pid ignored SIGTERM for 30s; left running" >&2
    if [ -n "$roe" ]; then tmux set-option -p -t "$paneid" remain-on-exit "$roe"; else tmux set-option -p -u -t "$paneid" remain-on-exit; fi
    failed=$((failed+1)); continue
  fi
  if [ -n "$sid" ] && [ "$(stat -c %Y "$SESSION_DIR/$sid.json" 2>/dev/null || echo 0)" -lt "$before" ]; then
    echo "  WARN: session file not rewritten on exit; restoring the last autosave"
  fi
  [ -n "$sid" ] && node "$HELPER" patch "$SESSION_DIR/$sid.json" "$livejson"
  tmux respawn-pane -k -t "$paneid" "$cmd"
  if [ -n "$roe" ]; then tmux set-option -p -t "$paneid" remain-on-exit "$roe"; else tmux set-option -p -u -t "$paneid" remain-on-exit; fi

  # Wait for the new instance's MCP socket before touching the next one.
  newpid=""
  for _ in $(seq 1 60); do
    newpid="$(find_instance "$(tmux display-message -p -t "$paneid" '#{pane_pid}')")" && \
      [ -S "/tmp/bukowski-mcp-$newpid.sock" ] && break
    newpid=""; sleep 0.5
  done
  if [ -n "$newpid" ]; then echo "  OK: restarted as pid $newpid"; done_=$((done_+1))
  else echo "  WARN: no MCP socket within 30s — check the pane" >&2; failed=$((failed+1)); fi
done

echo
if [ "$GO" = 1 ]; then
  echo "restarted $done_, failed $failed, up to date $fresh"
else
  echo "dry-run: $stale to restart, $fresh up to date. Re-run with --go to apply."
fi
