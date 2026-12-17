#!/bin/sh
set -eu

dir=${1:?managed settings directory required}

# Restricted mode still applies managed settings, which can allow commands, add hooks or connect MCP servers.
refuse() {
  echo "Cannot verify the reviewer's restrictions: Claude Code applies managed settings at $1. Use a reviewer host without managed Claude Code settings, or a Codex reviewer." >&2
  exit 1
}

[ -x "$(dirname "$dir")" ] || refuse "$dir"
if [ -e "$dir" ] || [ -L "$dir" ]; then
  [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ] || refuse "$dir"
  for name in managed-settings.json managed-settings.d managed-mcp.json; do
    if [ -e "$dir/$name" ] || [ -L "$dir/$name" ]; then refuse "$dir/$name"; fi
  done
fi
