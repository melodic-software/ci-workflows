#!/usr/bin/env bash
set -euo pipefail

version="0.20.0"
sha256="fc64ced0d1fa5c350f92f3cc4fe14c354d9e65c776f3301553e749eedaabf963"
sha256_arm64="7db57bca53d4e41f0499fe7cb1b3fc7843b209e912d9812618ae74335543875e"
release="https://github.com/melodic-software/gh-preflight/releases/download/v${version}"
actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

URL="${release}/linux-amd64" \
  SHA256="$sha256" \
  URL_ARM64="${release}/linux-arm64" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=gh-preflight \
  exec bash "$actions_dir/_shared/install-release.sh"
