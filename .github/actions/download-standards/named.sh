#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

readonly STANDARDS_REPOSITORY=melodic-software/standards

named=$(sed -n -e '/^standards_repository:/{s/^standards_repository:[[:space:]]*//' \
  -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//' -e "s/^\"\(.*\)\"$/\1/" \
  -e "s/^'\(.*\)'$/\1/" -e 'p;q;}')
printf '%s\n' "$named"
if [[ ${named,,} != "$STANDARDS_REPOSITORY" ]]; then
  echo "docs/conventions/source-control.yaml names ${named:-no standards_repository}, not $STANDARDS_REPOSITORY" >&2
  exit 1
fi
