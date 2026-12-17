#!/usr/bin/env bash
set -euo pipefail

PROJECT="${PROJECT:-}"
CONFIGURATION="${CONFIGURATION:?CONFIGURATION is required}"
LOCKED_MODE="${LOCKED_MODE:-}"

args=()
if [[ -n "${PROJECT// /}" ]]; then
  args+=("$PROJECT")
fi
args+=(--configuration "$CONFIGURATION" --nologo)
if [[ "$LOCKED_MODE" == 'true' ]]; then
  args+=(-p:RestoreLockedMode=true)
fi
dotnet build "${args[@]}"
