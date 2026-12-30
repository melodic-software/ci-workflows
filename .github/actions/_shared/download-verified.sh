#!/usr/bin/env bash
set -euo pipefail

: "${URL:?download-verified: URL is required}"
: "${SHA256:?download-verified: SHA256 is required}"
: "${OUTPUT:?download-verified: OUTPUT is required}"
readonly CONNECT_TIMEOUT_SECONDS=10
readonly DOWNLOAD_TIMEOUT_SECONDS=120
readonly RETRY_TIMEOUT_SECONDS=300

curl -q --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  --connect-timeout "$CONNECT_TIMEOUT_SECONDS" --max-time "$DOWNLOAD_TIMEOUT_SECONDS" \
  --retry 8 --retry-all-errors --retry-max-time "$RETRY_TIMEOUT_SECONDS" \
  --output "$OUTPUT" -- "$URL"
actual="$(sha256sum <"$OUTPUT")"
actual="${actual%% *}"
if [[ "$actual" != "${SHA256,,}" ]]; then
  rm -f -- "$OUTPUT"
  echo "download-verified: $URL has the SHA-256 $actual, not $SHA256" >&2
  exit 1
fi
