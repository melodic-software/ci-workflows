#!/usr/bin/env bash
set -euo pipefail

check="$(dirname -- "${BASH_SOURCE[0]}")/check.sh"

for head_ref in main refs/heads/fix/a gh-readonly-queue-notes; do
  PR_HEAD_REF="$head_ref" bash "$check"
done

for head_ref in '' refs/heads/ gh-readonly-queue GH-Readonly-Queue/main/pr-1 refs/heads/gh-readonly-queue/main; do
  if output="$(PR_HEAD_REF="$head_ref" bash "$check")"; then
    echo "The head branch '$head_ref' was accepted." >&2
    exit 1
  fi
  grep -qF 'Fix: push the commits to a branch with another name' <<<"$output"
done
