#!/usr/bin/env bash
# git log --remerge-diff asks the remote for files that only its own merge holds, and that refusal also loses the real files of the same request:
# https://github.com/git/git/blob/v2.53.0/promisor-remote.c#L285-L303
set -euo pipefail
shopt -s inherit_errexit
repository="$1"
shift

git -C "$repository" log -m --no-patch --format='%H %P' "$@" |
  awk '/^[0-9a-f]+ [0-9a-f]+ [0-9a-f]+$/ && !seen[$0]++' |
  while read -r merge ours theirs; do
    merge_bases="$(git -C "$repository" merge-base --all "$ours" "$theirs")" || (($? == 1))
    printf '%s\n' "$merge $ours $theirs" "$ours ${merge_bases//$'\n'/ }" "$theirs ${merge_bases//$'\n'/ }"
  done |
  git -C "$repository" diff-tree --stdin -m -r -p --no-renames >/dev/null
