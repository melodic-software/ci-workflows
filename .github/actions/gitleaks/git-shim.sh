#!/usr/bin/env bash
# gitleaks exits 0 when the git log it reads from fails: https://github.com/gitleaks/gitleaks/blob/v8.30.1/cmd/git.go#L90-L93
# It also exits 0 without reading further when git writes to stderr: https://github.com/gitleaks/gitleaks/blob/v8.30.1/sources/git.go#L226-L270
set -uo pipefail
for argument in "$@"; do
  if [[ "$argument" == log ]]; then
    status=0
    "${REAL_GIT:?}" "$@" 2>"${GIT_LOG_STATUS_FILE:?}.stderr" || status=$?
    printf '%s\n' "$status" >"$GIT_LOG_STATUS_FILE"
    exit "$status"
  fi
done
exec "${REAL_GIT:?}" "$@"
