#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
action_yml="$actions_dir/check-estate-extras/action.yml"

read_pin() {
  local value
  value="$(awk -v key="$1:" -v field="$2" '
    $1 == key { found = 1 }
    found && $1 == field { print $2; exit }
  ' "$action_yml")"
  if [[ -z "$value" ]]; then
    echo "::error::$action_yml has no $1. Fix: put the pin of sqruff back there; every check reads it from that file. Not a fix: switching the check off." >&2
    return 1
  fi
  printf '%s\n' "$value"
}

version="$(read_pin sqruff-version default:)"
sha256="$(read_pin sqruff-sha256 default:)"
sha256_arm64="$(read_pin SQRUFF_SHA256_ARM64 SQRUFF_SHA256_ARM64:)"
release="https://github.com/quarylabs/sqruff/releases/download/v${version}"

URL="${release}/sqruff-linux-x86_64-musl.tar.gz" \
  SHA256="$sha256" \
  URL_ARM64="${release}/sqruff-linux-aarch64-musl.tar.gz" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=sqruff \
  ARCHIVE_MEMBER=sqruff \
  exec bash "$actions_dir/_shared/install-release.sh"
