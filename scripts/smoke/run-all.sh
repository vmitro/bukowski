#!/usr/bin/env bash
# Run all smoke tests in order. Fast checks first so we fail before
# paying the cost of slow PTY-based ones.

set -u
here="$(cd "$(dirname "$0")" && pwd)"
# Smokes set fake session ids; keep them out of the real log.
export BUKOWSKI_SESSION_ID_LOG="${BUKOWSKI_SESSION_ID_LOG:-/dev/null}"

# Alias claims are persisted per instance (~/.bukowski/aliases by default).
# Several tests claim names, so without this the suite writes into the real
# store and leaves live claims behind for the running fleet to trip over.
BUKOWSKI_ALIAS_ROOT="$(mktemp -d -t bukowski-smoke-aliases-XXXXXX)"
export BUKOWSKI_ALIAS_ROOT
trap 'rm -rf "$BUKOWSKI_ALIAS_ROOT"' EXIT

scripts=(
  "$here/01-require.sh"
  "$here/02-boot.js"
  "$here/14-scroll-follow-after-resize.js"
  "$here/18-keymap.js"
  "$here/27-mouse-capture.js"
  "$here/17-tab-keys.js"
  "$here/22-pane-identity.js"
  "$here/23-socket-binding.js"
  "$here/24-session-id-ownership.js"
  "$here/37-session-autosave.js"
  "$here/29-pane-binding.js"
  "$here/25-bridge-log.js"
  "$here/26-external-agent-identity.js"
  "$here/28-agent-aliases.js"
  "$here/30-notifications.js"
  "$here/38-user-sink.js"
  "$here/21-list-agents-aliases.js"
  "$here/20-fipa-reply-tools.js"
  "$here/10-local-alias-fipa.js"
  "$here/34-sender-identity.js"
  "$here/35-chat-reachability.js"
  "$here/11-events.js"
  "$here/31-federated-kind.js"
  "$here/32-federated-aliases.js"
  "$here/33-alias-persistence.js"
  "$here/39-alias-follows-session.js"
  "$here/40-whoami.js"
  "$here/41-live-session-id.js"
  "$here/42-external-bridge-pair.js"
  "$here/43-codex-foreign-rollout.js"
  "$here/44-restore-zoom.js"
  "$here/45-seat-instructions.js"
  "$here/46-probe-unstamped.js"
  "$here/47-bridge-tool-skew.js"
  "$here/48-receiver-identity.js"
  "$here/49-alt-prefix.js"
  "$here/50-reply-hints.js"
  "$here/51-notify-options.js"
  "$here/60-submit-for-review.js"
  "$here/61-fipa-redact.js"
  "$here/62-user-reactions.js"
  "$here/52-command-completion.js"
  "$here/53-election-residents.js"
  "$here/54-dashboard-session-identity.js"
  "$here/55-tatr-format.js"
  "$here/56-repo-tasks.js"
  "$here/57-host-reclaim.js"
  "$here/58-presence-events.js"
  "$here/19-stale-federated-roster.js"
  "$here/03-federation.js"
  "$here/09-external-agent-federation.js"
  "$here/05-channels.js"
  "$here/15-dashboard-entry-ownership.js"
  "$here/16-digest-since-rev.js"
  "$here/36-dashboard-archive.js"
  "$here/06-dashboard-store.js"
  "$here/07-dashboard.js"
  "$here/08-dashboard-pane.js"
)

failed=0
for s in "${scripts[@]}"; do
  echo "==> $(basename "$s")"
  if ! "$s"; then
    echo "==> FAILED: $(basename "$s")"
    failed=$((failed + 1))
  fi
  echo
done

if [ "$failed" -gt 0 ]; then
  echo "$failed smoke test(s) failed"
  exit 1
fi
echo "all smoke tests passed"
