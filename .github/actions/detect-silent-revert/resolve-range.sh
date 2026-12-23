#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
before="${EVENT_BEFORE:-}"
after="${EVENT_AFTER:-}"
if [[ -z "$after" ]]; then
  after="$(git rev-parse HEAD)"
fi

zero_sha="0000000000000000000000000000000000000000"
if [[ -n "$before" && "$before" != "$zero_sha" ]] &&
  git cat-file -e "${before}^{commit}" 2>/dev/null &&
  git merge-base --is-ancestor "$before" "$after" 2>/dev/null; then
  {
    echo "mode=range"
    echo "target=${before}..${after}"
  } >>"$GITHUB_OUTPUT"
else
  echo "::warning::No usable push range (before='${before:-<unset>}'); scanning only the head commit ${after}."
  {
    echo "mode=commit"
    echo "target=${after}"
  } >>"$GITHUB_OUTPUT"
fi
