#!/usr/bin/env bash
set -euo pipefail

: "${STANDARDS_ROOT:?STANDARDS_ROOT is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

if [[ -f "$STANDARDS_ROOT/distribution/sync-manifest.mjs" ]]; then
  echo "node=true" >>"$GITHUB_OUTPUT"
else
  echo "node=false" >>"$GITHUB_OUTPUT"
  echo "Pinned standards ref predates the Node engine: no dependencies to install."
fi
