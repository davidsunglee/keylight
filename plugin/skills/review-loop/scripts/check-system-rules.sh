#!/bin/sh
set -eu

config_dir=${1:?system configuration directory required}
rules_dir=$config_dir/rules

cannot_verify() {
  echo "Cannot verify the reviewer's system command rules at $rules_dir. Use an approved host without system command rules." >&2
  exit 1
}

[ -x "$(dirname "$config_dir")" ] || cannot_verify
if [ -e "$config_dir" ] || [ -L "$config_dir" ]; then
  [ -d "$config_dir" ] && [ -x "$config_dir" ] || cannot_verify
fi
if [ -e "$rules_dir" ] || [ -L "$rules_dir" ]; then
  [ -d "$rules_dir" ] && [ -r "$rules_dir" ] && [ -x "$rules_dir" ] || cannot_verify
  matching=$(find "$rules_dir/." ! -name . -prune -type f -name '*.rules' -print) || cannot_verify
  [ -z "$matching" ] || cannot_verify
fi
