#!/usr/bin/env bash
set -euo pipefail

: "${GOLANGCI_LINT_VERSION:?GOLANGCI_LINT_VERSION is required}"
: "${GOLANGCI_LINT_SHA256:?GOLANGCI_LINT_SHA256 is required}"
: "${GOLANGCI_LINT_SHA256_ARM64:?GOLANGCI_LINT_SHA256_ARM64 is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
version="$GOLANGCI_LINT_VERSION"
archive_name="golangci-lint-${version}-linux-amd64.tar.gz"
member="golangci-lint-${version}-linux-amd64/golangci-lint"
url="https://github.com/golangci/golangci-lint/releases/download/v${version}/${archive_name}"
arm64_archive_name="golangci-lint-${version}-linux-arm64.tar.gz"
arm64_member="golangci-lint-${version}-linux-arm64/golangci-lint"
arm64_url="https://github.com/golangci/golangci-lint/releases/download/v${version}/${arm64_archive_name}"

URL="$url" \
  SHA256="$GOLANGCI_LINT_SHA256" \
  URL_ARM64="$arm64_url" \
  SHA256_ARM64="$GOLANGCI_LINT_SHA256_ARM64" \
  BIN="golangci-lint" \
  ARCHIVE_MEMBER="$member" \
  ARCHIVE_MEMBER_ARM64="$arm64_member" \
  bash "$here/../_shared/install-release.sh"

binary="$RUNNER_TEMP/ci-workflows/bin/golangci-lint"
actual="$("$binary" version --short)"
if [[ "$actual" != "$version" ]]; then
  echo "::error::Expected golangci-lint $version, got $actual."
  exit 1
fi
echo "binary=$binary" >>"$GITHUB_OUTPUT"
