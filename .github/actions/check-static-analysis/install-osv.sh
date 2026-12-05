#!/usr/bin/env bash
set -euo pipefail

if command -v osv-scanner >/dev/null 2>&1; then
  command -v osv-scanner
  exit 0
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
pin_file="$script_dir/../../osv-scanner-pin.json"

if [[ ! -f "$pin_file" ]]; then
  echo "check-osv-scanner: pin file not found at $pin_file" >&2
  exit 2
fi

if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo "check-osv-scanner: preinstalled osv-scanner not found and verified download requires Linux x86_64." >&2
  exit 2
fi

osv_version="$(jq -er '.version' "$pin_file")"
osv_asset="$(jq -er '.binary.asset' "$pin_file")"
osv_sha256="$(jq -er '.binary.sha256' "$pin_file")"
prov_asset="$(jq -er '.provenance.asset' "$pin_file")"
prov_sha256="$(jq -er '.provenance.sha256' "$pin_file")"
prov_source_uri="$(jq -er '.provenance.sourceUri' "$pin_file")"
prov_source_tag="$(jq -er '.provenance.sourceTag' "$pin_file")"
verifier_repo="$(jq -er '.verifier.repository' "$pin_file")"
verifier_version="$(jq -er '.verifier.version' "$pin_file")"
verifier_asset="$(jq -er '.verifier.asset' "$pin_file")"
verifier_sha256="$(jq -er '.verifier.sha256' "$pin_file")"

for hash in "$osv_sha256" "$prov_sha256" "$verifier_sha256"; do
  if [[ ! "$hash" =~ ^[0-9a-f]{64}$ ]]; then
    echo "check-osv-scanner: supply-chain pins must be lowercase SHA-256 values." >&2
    exit 2
  fi
done

work_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/osv-scanner.XXXXXX")"
binary="$work_dir/$osv_asset"
provenance="$work_dir/$prov_asset"
verifier="$work_dir/$verifier_asset"

download() {
  curl --fail --show-error --location --proto '=https' \
    --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 180 \
    --retry 5 --retry-all-errors --retry-max-time 240 \
    --output "$2" "$1"
}

release="https://github.com/google/osv-scanner/releases/download/v${osv_version}"
download "$release/$osv_asset" "$binary"
download "$release/$prov_asset" "$provenance"
download \
  "https://github.com/${verifier_repo}/releases/download/v${verifier_version}/${verifier_asset}" \
  "$verifier"

printf '%s  %s\n' "$osv_sha256" "$binary" | sha256sum --check --strict - >&2
printf '%s  %s\n' "$prov_sha256" "$provenance" | sha256sum --check --strict - >&2
printf '%s  %s\n' "$verifier_sha256" "$verifier" | sha256sum --check --strict - >&2
chmod 500 -- "$binary" "$verifier"

"$verifier" verify-artifact "$binary" \
  --provenance-path "$provenance" \
  --source-uri "$prov_source_uri" \
  --source-tag "$prov_source_tag" >&2

version_output="$("$binary" --version)"
if [[ ! "$version_output" =~ (^|[^0-9])${osv_version//./\\.}([^0-9]|$) ]]; then
  echo "check-osv-scanner: expected OSV-Scanner $osv_version, got: $version_output" >&2
  exit 2
fi

printf '%s\n' "$binary"
