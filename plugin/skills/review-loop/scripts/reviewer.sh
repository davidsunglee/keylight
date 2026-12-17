#!/bin/sh
set -eu

worktree=${1:?task worktree required}
shift
scripts=$(cd "$(dirname "$0")" && pwd)
cd "$worktree"

if ! verified_args=$(bun "$scripts/codex-review-policy.ts"); then
  exit 1
fi
while IFS= read -r arg; do
  set -- "$arg" "$@"
done <<EOF
$verified_args
EOF

# notify runs its command outside the sandbox at the end of each turn.
exec codex exec -C "$PWD" -s read-only -c 'approval_policy="never"' -c 'notify=[]' --ignore-rules "$@"
