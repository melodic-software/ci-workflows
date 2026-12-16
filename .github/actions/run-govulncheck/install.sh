#!/usr/bin/env bash
set -euo pipefail

: "${GOVULNCHECK_VERSION:?}" "${GOVULNCHECK_MODULE_SUM:?}" "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"

module="golang.org/x/vuln"
version="v${GOVULNCHECK_VERSION}"
tool_root="${RUNNER_TEMP}/ci-workflows/govulncheck"
mkdir -p -- "$tool_root"

metadata="$tool_root/module.json"
go mod download -json "${module}@${version}" >"$metadata"
jq -e --arg version "$version" --arg sum "$GOVULNCHECK_MODULE_SUM" \
  '.Version == $version and .Sum == $sum and (.Error? == null)' \
  "$metadata" >/dev/null ||
  {
    echo '::error::govulncheck module identity/checksum verification failed.'
    exit 2
  }

GOBIN="$tool_root" go install "${module}/cmd/govulncheck@${version}"
binary="$tool_root/govulncheck"
go version -m "$binary" >"$tool_root/build-info.txt"
grep -F $'mod\tgolang.org/x/vuln\t'"$version"$'\t'"$GOVULNCHECK_MODULE_SUM" \
  "$tool_root/build-info.txt" >/dev/null ||
  {
    echo '::error::installed govulncheck binary does not match the authenticated module.'
    exit 2
  }

echo "binary=$binary" >>"$GITHUB_OUTPUT"
