#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

eligible=false
if [[ "${GITHUB_REF:-}" == "refs/heads/main" ]]; then
  if [[ "${EVENT_NAME:-}" != "workflow_dispatch" || "${DISPATCH_PUBLISH:-false}" == "true" ]]; then
    eligible=true
  fi
fi

echo "eligible=${eligible}" >>"$GITHUB_OUTPUT"
