#!/usr/bin/env bash
set -euo pipefail

version="0.15.0"
sha256="b4d1f2a2d4171abd18f8efd085c19b8a66add2a06aa64fdf78687fbf348ae74b"
sha256_arm64="b53b34fd3637761bcb5955676b9c74b4e5d69b33cfdf71fd710dd6422e63e210"
release="https://github.com/melodic-software/gh-preflight/releases/download/v${version}"
actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

URL="${release}/linux-amd64" \
  SHA256="$sha256" \
  URL_ARM64="${release}/linux-arm64" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=gh-preflight \
  exec bash "$actions_dir/_shared/install-release.sh"
