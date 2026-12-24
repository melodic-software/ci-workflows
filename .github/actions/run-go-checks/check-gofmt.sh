#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

mapfile -d '' -t files < <(git ls-files -z -- '*.go')
if ((${#files[@]} == 0)); then
  echo '::error::Go module contains no tracked .go files.'
  exit 2
fi

problems="$(mktemp)"
trap 'rm -f -- "$problems"' EXIT
status=0
unformatted="$(gofmt -l "${files[@]}" 2>"$problems")" || status=$?
[[ ! -s "$problems" ]] || print_without_commands "$problems"
if ((status != 0)); then
  echo "::error::gofmt ended with exit code $status, so the format of the module is not judged. Fix: correct what gofmt reports above, such as a syntax error, then run 'gofmt -l .' in the module folder. Not a fix: turning this check off."
  exit "$status"
fi
if [[ -n "$unformatted" ]]; then
  message="gofmt would change the files below. Fix: run 'gofmt -w <file>' for each in the module folder, then commit. Not a fix: turning this check off."
  printf '::error::%s\n' "$(escape_data "$message"$'\n'"$unformatted")"
  exit 1
fi
