#!/usr/bin/env bash
set -euo pipefail

mapfile -d '' -t files < <(git ls-files -z -- '*.go')
if ((${#files[@]} == 0)); then
  echo '::error::Go module contains no tracked .go files.'
  exit 2
fi

unformatted="$(gofmt -l "${files[@]}")"
if [[ -n "$unformatted" ]]; then
  printf '::error::gofmt required for:\n%s\n' "$unformatted"
  exit 1
fi
