#!/usr/bin/env bash
set -euo pipefail

version="0.45.0"
sha256="473b68200b1e041472f9b7dadcc363f5962b50b09c3d00feafe98afb154c0421"
sha256_arm64="2e5a1fb18cbfc6c273d475971c04824281cb5f2b20627f79402f240717818512"
release="https://github.com/quarylabs/sqruff/releases/download/v${version}"
actions_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

URL="${release}/sqruff-linux-x86_64-musl.tar.gz" \
  SHA256="$sha256" \
  URL_ARM64="${release}/sqruff-linux-aarch64-musl.tar.gz" \
  SHA256_ARM64="$sha256_arm64" \
  BIN=sqruff \
  ARCHIVE_MEMBER=sqruff \
  exec bash "$actions_dir/_shared/install-release.sh"
