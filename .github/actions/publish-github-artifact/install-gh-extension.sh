#!/usr/bin/env bash
set -euo pipefail

: "${EXT_REPO:?install-gh-extension: EXT_REPO is required}"
: "${EXT_VERSION:?install-gh-extension: EXT_VERSION is required}"
: "${EXT_ASSET:?install-gh-extension: EXT_ASSET is required}"
: "${EXT_SHA256:?install-gh-extension: EXT_SHA256 is required}"

owner="${EXT_REPO%%/*}"
name="${EXT_REPO#*/}"
if [[ -z "$owner" || -z "$name" || "$owner/$name" != "$EXT_REPO" ]]; then
  echo "install-gh-extension: EXT_REPO must be OWNER/REPO, got '$EXT_REPO'" >&2
  exit 2
fi
if [[ ! "$EXT_SHA256" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo "install-gh-extension: EXT_SHA256 must be 64 hex characters" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ext_root="${GH_EXTENSIONS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/gh/extensions}"

if [[ -z "${EXT_SOURCE_BIN:-}" ]]; then
  : "${RUNNER_TEMP:?install-gh-extension: RUNNER_TEMP is required}"
  ext_url_arm64=""
  ext_sha256_arm64=""
  if [[ -n "${EXT_ASSET_ARM64:-}" && -n "${EXT_SHA256_ARM64:-}" && "$EXT_ASSET" == "linux-amd64" ]]; then
    ext_url_arm64="https://github.com/${EXT_REPO}/releases/download/v${EXT_VERSION}/${EXT_ASSET_ARM64}"
    ext_sha256_arm64="$EXT_SHA256_ARM64"
  fi
  URL="https://github.com/${EXT_REPO}/releases/download/v${EXT_VERSION}/${EXT_ASSET}" \
    SHA256="$EXT_SHA256" \
    URL_ARM64="$ext_url_arm64" \
    SHA256_ARM64="$ext_sha256_arm64" \
    BIN="$name" \
    VERSION_CMD="${EXT_VERSION_CMD:---help}" \
    bash "$script_dir/../_shared/install-release.sh" >/dev/null
  src_bin="${RUNNER_TEMP%/}/ci-workflows/bin/${name}"
else
  src_bin="$EXT_SOURCE_BIN"
  printf '%s  %s\n' "$EXT_SHA256" "$src_bin" | sha256sum -c --strict - >/dev/null
fi

ext_dir="$ext_root/$name"
dest_bin="$ext_dir/$name"
install -d -m 0755 -- "$ext_dir"
install -m 0755 -- "$src_bin" "$dest_bin"
printf 'owner: %s\nname: %s\nhost: github.com\ntag: v%s\nispinned: true\npath: %s\n' \
  "$owner" "$name" "$EXT_VERSION" "$dest_bin" >"$ext_dir/manifest.yml"
