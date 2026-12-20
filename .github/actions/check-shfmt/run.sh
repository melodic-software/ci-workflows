#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
shfmt_dir="$here/../shfmt"
action_yml="$shfmt_dir/action.yml"

version="$(awk '/^  version:/{f=1} f && /^    default:/{print $2; exit}' "$action_yml")"
sha256="$(awk '/^  sha256:/{f=1} f && /^    default:/{print $2; exit}' "$action_yml")"

if [[ -z "$version" || -z "$sha256" ]]; then
  echo "::error::check-shfmt: could not read pinned version/sha256 from $action_yml." >&2
  exit 2
fi

runtime_bin="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
runtime_bin="${runtime_bin%/}/ci-workflows/bin"

URL="https://github.com/mvdan/sh/releases/download/v${version}/shfmt_v${version}_linux_amd64" \
  SHA256="$sha256" \
  BIN="shfmt" \
  ASSET_CACHE_DIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ci-workflows-release-cache/shfmt" \
  bash "$here/../_shared/install-release.sh"

export PATH="${runtime_bin}:$PATH"
exec bash "$shfmt_dir/run.sh"
