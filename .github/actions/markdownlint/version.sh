#!/usr/bin/env bash
set -euo pipefail

checkout="$(bash "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/checkout.sh")"
version="$(jq -r '.devDependencies["markdownlint-cli2"] // .dependencies["markdownlint-cli2"] // ""' "$checkout/package.json" || true)"
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::markdownlint: package.json of melodic-software/standards at ${checkout##*/} must name one exact markdownlint-cli2 version, but has '${version:-none}'. Fix: set devDependencies[\"markdownlint-cli2\"] there to an exact X.Y.Z version. Not a fix: a version range there, or a version set in this action or its caller." >&2
  exit 2
fi
printf '%s\n' "$version"
