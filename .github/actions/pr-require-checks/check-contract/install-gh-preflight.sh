#!/usr/bin/env bash
set -euo pipefail

version="0.18.0"
sha256="594bb911841260942167b4e574b1eb289f6a7900a4cf7744f5f966971c497a13"
sha256_arm64="ef9edee586e25aa50115d3c443cc3dd0d67bdbd98b41ed462b66f5e907b1e92f"
release="https://github.com/melodic-software/gh-preflight/releases/download/v${version}"
actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

URL="${release}/linux-amd64" \
  SHA256="$sha256" \
  URL_ARM64="${release}/linux-arm64" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=gh-preflight \
  exec bash "$actions_dir/_shared/install-release.sh"
