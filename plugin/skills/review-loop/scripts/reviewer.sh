#!/bin/sh
set -eu

worktree=${1:?task worktree required}
shift
cd "$worktree"

if ! startup=$(codex app-server --print-startup-config </dev/null); then
  echo 'Cannot verify the reviewer policy. Use Codex with working app-server startup configuration reporting.' >&2
  exit 1
fi

# Startup reporting omits the contents of managed command rules.
if ! printf '%s\n' "$startup" | jq -es '
  length == 1 and (.[0] |
    type == "object" and (.appServerVersion | type == "string") and
    (.configRequirements | type == "object" and has("requirements") and .requirements == null))
' >/dev/null; then
  echo 'Cannot verify read-only, never-approval reviewer execution under this Codex configuration. Use an approved host that can verify the boundary.' >&2
  exit 1
fi

exec codex exec -C "$PWD" -s read-only -c 'approval_policy="never"' --ignore-rules "$@"
