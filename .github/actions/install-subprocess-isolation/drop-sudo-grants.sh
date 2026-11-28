#!/usr/bin/env bash
set -euo pipefail

etc=$1
shift
alternatives=$(printf '%s\n' "$@" | sed 's/[]\/$*.^|[(){}+?]/\\&/g' | paste -sd '|')
rule="^[[:space:]]*([^#[:space:]][^[:space:]]*,)?($alternatives)(,[^[:space:]]*)?[[:space:]]"

shopt -s nullglob
for file in "$etc"/sudoers.d/*; do
  if grep -Eq "$rule" "$file"; then
    rm -f -- "$file"
    echo "removed sudo drop-in: $file"
  fi
done
if [[ -f $etc/sudoers ]] && grep -Eq "$rule" "$etc/sudoers"; then
  sed -i -E "/$rule/d" "$etc/sudoers"
  echo "dropped the runner's rules from $etc/sudoers"
fi
