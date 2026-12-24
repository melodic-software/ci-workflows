#!/usr/bin/env bash
# gitleaks exits 0 when the git log it reads from fails: https://github.com/gitleaks/gitleaks/blob/v8.30.1/cmd/git.go#L90-L93
# It also exits 0 without reading further when git writes to stderr: https://github.com/gitleaks/gitleaks/blob/v8.30.1/sources/git.go#L226-L270
set -uo pipefail

is_log=false
is_remerge=false
octopus_arguments=()
for argument in "$@"; do
  if [[ "$argument" == --remerge-diff ]]; then
    is_remerge=true
    # git skips --remerge-diff for a merge with more than two parents: https://github.com/git/git/blob/v2.53.0/log-tree.c#L1128-L1135
    octopus_arguments+=(--cc --min-parents=3)
  else
    octopus_arguments+=("$argument")
  fi
  if [[ "$argument" == log ]]; then is_log=true; fi
done

read_history() {
  if [[ "$is_remerge" == false ]]; then
    "${REAL_GIT:?}" "$@"
    return
  fi
  # gitleaks names a file b/<path> after a header line it does not know, such as "remerge CONFLICT": https://github.com/gitleaks/go-gitdiff/blob/v0.9.1/gitdiff/file_header.go#L69-L114
  "${REAL_GIT:?}" "$@" | LC_ALL=C sed '/^remerge /d' &&
    "$REAL_GIT" "${octopus_arguments[@]}" | LC_ALL=C awk -f "$(dirname -- "${BASH_SOURCE[0]}")/combined-diff.awk"
}

[[ "$is_log" == true ]] || exec "${REAL_GIT:?}" "$@"
status=0
read_history "$@" 2>"${GIT_LOG_STATUS_FILE:?}.stderr" || status=$?
printf '%s\n' "$status" >"$GIT_LOG_STATUS_FILE"
exit "$status"
