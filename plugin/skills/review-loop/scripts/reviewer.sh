#!/bin/sh
set -eu

worktree=${1:?task worktree required}
shift
scripts=$(cd "$(dirname "$0")" && pwd)
cd "$worktree"

if ! startup=$(codex app-server --print-startup-config </dev/null); then
  echo 'Cannot verify the reviewer policy. Use Codex with working app-server startup configuration reporting.' >&2
  exit 1
fi

# Startup reporting omits the contents of managed command rules.
if ! printf '%s\n' "$startup" | jq -es '
  length == 1 and (.[0] |
    type == "object" and
    (.configRequirements | type == "object" and has("requirements") and .requirements == null))
' >/dev/null; then
  echo 'Cannot verify read-only, never-approval reviewer execution. The Codex startup report must explicitly show no managed requirements.' >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin|Linux) sh "$scripts/check-system-rules.sh" /etc/codex ;;
  *) echo 'Cannot verify system command rules on this platform. Use an approved macOS or Linux reviewer host.' >&2; exit 1 ;;
esac

if ! verified_args=$(bun "$scripts/reviewer-mcp.ts"); then
  exit 1
fi
while IFS= read -r arg; do
  set -- "$arg" "$@"
done <<EOF
$verified_args
EOF

# notify runs its command outside the sandbox at the end of each turn.
exec codex exec -C "$PWD" -s read-only -c 'approval_policy="never"' -c 'notify=[]' --ignore-rules "$@"
