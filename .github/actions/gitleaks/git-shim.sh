#!/usr/bin/env bash
# gitleaks exits 0 when the git log it reads from fails: https://github.com/gitleaks/gitleaks/blob/v8.30.1/cmd/git.go#L90-L93
set -uo pipefail
status=0
"${REAL_GIT:?}" "$@" || status=$?
for argument in "$@"; do
  if [[ "$argument" == log ]]; then
    printf '%s\n' "$status" >"${GIT_LOG_STATUS_FILE:?}"
    break
  fi
done
exit "$status"
