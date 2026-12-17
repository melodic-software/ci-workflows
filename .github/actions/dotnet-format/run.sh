#!/usr/bin/env bash
set -euo pipefail

mode="${1:?mode is required}"
shift
PROJECT="${PROJECT:-}"

args=()
if [[ -n "${PROJECT// /}" ]]; then
  args+=("$PROJECT")
fi
dotnet format "$mode" "${args[@]}" "$@" --verify-no-changes
