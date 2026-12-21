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

arch="$(uname -m)"
if [[ "$(uname -s)" != Linux || ("$arch" != x86_64 && "$arch" != aarch64 && "$arch" != arm64) ]]; then
  echo "check-osv-scanner: preinstalled osv-scanner not found and verified download requires Linux x86_64 or arm64." >&2
  exit 2
fi

osv_version="$(jq -er '.version' "$pin_file")"
if [[ "$arch" == aarch64 || "$arch" == arm64 ]]; then
  osv_asset="$(jq -er '.binaryArm64.asset' "$pin_file")"
  osv_sha256="$(jq -er '.binaryArm64.sha256' "$pin_file")"
  verifier_repo="$(jq -er '.verifierArm64.repository' "$pin_file")"
  verifier_version="$(jq -er '.verifierArm64.version' "$pin_file")"
  verifier_asset="$(jq -er '.verifierArm64.asset' "$pin_file")"
  verifier_sha256="$(jq -er '.verifierArm64.sha256' "$pin_file")"
else
  osv_asset="$(jq -er '.binary.asset' "$pin_file")"
  osv_sha256="$(jq -er '.binary.sha256' "$pin_file")"
  verifier_repo="$(jq -er '.verifier.repository' "$pin_file")"
  verifier_version="$(jq -er '.verifier.version' "$pin_file")"
  verifier_asset="$(jq -er '.verifier.asset' "$pin_file")"
  verifier_sha256="$(jq -er '.verifier.sha256' "$pin_file")"
fi
prov_asset="$(jq -er '.provenance.asset' "$pin_file")"
prov_sha256="$(jq -er '.provenance.sha256' "$pin_file")"
prov_source_uri="$(jq -er '.provenance.sourceUri' "$pin_file")"
prov_source_tag="$(jq -er '.provenance.sourceTag' "$pin_file")"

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

cache_dir="${OSV_CACHE_DIR:-}"
if [[ -z "$cache_dir" && -n "${RUNNER_TEMP:-}" ]]; then
  cache_dir="${RUNNER_TEMP%/}/ci-workflows-release-cache/osv-scanner"
fi
if [[ -n "$cache_dir" ]]; then
  install -d -m 0755 -- "$cache_dir"
fi

download() {
  curl --fail --show-error --location --proto '=https' \
    --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 180 \
    --retry 5 --retry-all-errors --retry-max-time 240 \
    --output "$2" "$1"
}

fetch_verified_asset() {
  local url="$1" dest="$2" expected_sha="$3" name="$4" cached=""
  if [[ -n "$cache_dir" ]]; then
    cached="$cache_dir/$name"
  fi
  if [[ -n "$cached" && -f "$cached" ]] &&
    printf '%s  %s\n' "$expected_sha" "$cached" | sha256sum --check --strict - >/dev/null 2>&1; then
    cp -- "$cached" "$dest"
    return 0
  fi
  download "$url" "$dest"
  printf '%s  %s\n' "$expected_sha" "$dest" | sha256sum --check --strict - >&2
  if [[ -n "$cached" ]]; then
    cp -- "$dest" "${cached}.tmp.$$"
    mv -f -- "${cached}.tmp.$$" "$cached"
  fi
}

release="https://github.com/google/osv-scanner/releases/download/v${osv_version}"
fetch_verified_asset "$release/$osv_asset" "$binary" "$osv_sha256" "$osv_asset"
fetch_verified_asset "$release/$prov_asset" "$provenance" "$prov_sha256" "$prov_asset"
fetch_verified_asset \
  "https://github.com/${verifier_repo}/releases/download/v${verifier_version}/${verifier_asset}" \
  "$verifier" "$verifier_sha256" "$verifier_asset"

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
