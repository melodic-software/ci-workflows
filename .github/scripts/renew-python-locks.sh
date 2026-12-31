#!/usr/bin/env bash
set -euo pipefail

: "${VERSION_BUMP_DEPENDENCIES_BEFORE:?}"
jq -r '.[] | select(.tool.source.type == "pypi") | [.tool.source.package, .version, .tool.file] | @tsv' \
  <<<"${VERSION_BUMP_READY:-[]}" |
  while IFS=$'\t' read -r package version file; do
    lock="$(dirname -- "$file")/$package-requirements.txt"
    [[ -f "$lock" ]] || continue
    uv pip compile --quiet --no-config --no-header --no-annotate --universal --python-version 3.11 \
      --only-binary :all: --generate-hashes --upgrade --exclude-newer "$VERSION_BUMP_DEPENDENCIES_BEFORE" \
      --exclude-newer-package "$package=false" --output-file "$lock" - <<<"$package==$version" >/dev/null
  done
