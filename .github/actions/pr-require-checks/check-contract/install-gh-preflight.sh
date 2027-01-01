#!/usr/bin/env bash
set -euo pipefail

version="0.19.0"
sha256="858b514131b690832c107548f3f5eeb196fa636e31c4b709d4fb98a2b47e8aa0"
sha256_arm64="ff6573aec6f47df2cd256d8656c8f8f7111b966dd7cdeab1e2080804d22b097b"
release="https://github.com/melodic-software/gh-preflight/releases/download/v${version}"
actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

URL="${release}/linux-amd64" \
  SHA256="$sha256" \
  URL_ARM64="${release}/linux-arm64" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=gh-preflight \
  exec bash "$actions_dir/_shared/install-release.sh"
