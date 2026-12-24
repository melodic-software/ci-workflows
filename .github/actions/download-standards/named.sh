#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

readonly STANDARDS_REPOSITORY=melodic-software/standards

input=$(cat)
input=${input#$'\xef\xbb\xbf'}

if jq -e 'type == "object"' >/dev/null 2>&1 <<<"$input"; then
  named=$(jq -r '.conventions
    | if type == "object" and has("standardsRepository") then
        .standardsRepository | if type == "string" and . != "" and (test("\\p{Cc}") | not) then . else tojson end
      else "" end' <<<"$input")
else
  named=$(sed -n -e '/^standards_repository:/{s/^standards_repository:[[:space:]]*//' \
    -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//' -e "s/^\"\(.*\)\"$/\1/" \
    -e "s/^'\(.*\)'$/\1/" -e 'p;q;}' <<<"$input")
fi
printf '%s\n' "$named"
if [[ ${named,,} != "$STANDARDS_REPOSITORY" ]]; then
  echo "automation.json#conventions.standardsRepository / docs/conventions/source-control.yaml names ${named:-no standards_repository}, not $STANDARDS_REPOSITORY" >&2
  exit 1
fi
