#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "${CHECKOUT:-}" in
  true)
    path="$(bash "$script_dir/checkout.sh")"
    sha="${path##*/}"
    ;;
  false)
    path=''
    sha="$(bash "$script_dir/resolve.sh")"
    ;;
  *)
    echo "::error::download-standards: checkout must be true or false, not '${CHECKOUT:-}'"
    exit 1
    ;;
esac
{
  echo "sha=$sha"
  echo "path=$path"
} >>"$GITHUB_OUTPUT"
