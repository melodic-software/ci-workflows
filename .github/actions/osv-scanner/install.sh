#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::options-json must be a JSON object.'
    exit 2
  fi
  unknown_keys="$(jq -r 'keys - ["osv-version","osv-asset","osv-sha256","osv-arm64-asset","osv-arm64-sha256","osv-provenance-sha256","slsa-verifier-version","slsa-verifier-sha256","slsa-verifier-arm64-sha256"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::options-json contains unsupported key(s): $unknown_keys"
    exit 2
  fi
  read_pin_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_pin_option osv-version OSV_VERSION
  read_pin_option osv-asset OSV_ASSET
  read_pin_option osv-sha256 OSV_SHA256
  read_pin_option osv-arm64-asset OSV_ARM64_ASSET
  read_pin_option osv-arm64-sha256 OSV_ARM64_SHA256
  read_pin_option osv-provenance-sha256 OSV_PROVENANCE_SHA256
  read_pin_option slsa-verifier-version SLSA_VERIFIER_VERSION
  read_pin_option slsa-verifier-sha256 SLSA_VERIFIER_SHA256
  read_pin_option slsa-verifier-arm64-sha256 SLSA_VERIFIER_ARM64_SHA256
fi

: "${OSV_VERSION:?OSV_VERSION is required}"
: "${OSV_ASSET:?OSV_ASSET is required}"
: "${OSV_SHA256:?OSV_SHA256 is required}"
: "${OSV_PROVENANCE_SHA256:?OSV_PROVENANCE_SHA256 is required}"
: "${SLSA_VERIFIER_VERSION:?SLSA_VERIFIER_VERSION is required}"
: "${SLSA_VERIFIER_SHA256:?SLSA_VERIFIER_SHA256 is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

if [[ "${RUNNER_OS:-}" != Linux || ("${RUNNER_ARCH:-}" != X64 && "${RUNNER_ARCH:-}" != ARM64) ]]; then
  echo '::error::The native OSV-Scanner release requires a Linux X64 or ARM64 runner.'
  exit 2
fi
slsa_verifier_asset="slsa-verifier-linux-amd64"
if [[ "${RUNNER_ARCH:-}" == ARM64 ]]; then
  slsa_verifier_asset="slsa-verifier-linux-arm64"
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  pin_file="$script_dir/../../osv-scanner-pin.json"
  if [[ -z "${OSV_ARM64_ASSET:-}" || -z "${OSV_ARM64_SHA256:-}" || -z "${SLSA_VERIFIER_ARM64_SHA256:-}" ]]; then
    if [[ ! -f "$pin_file" ]] || [[ "$(jq -er '.version' "$pin_file")" != "$OSV_VERSION" ]] || [[ "$(jq -er '.verifierArm64.version' "$pin_file")" != "$SLSA_VERIFIER_VERSION" ]]; then
      echo '::error::ARM64 OSV-Scanner pins are missing or do not match the requested version.'
      exit 2
    fi
    OSV_ARM64_ASSET="${OSV_ARM64_ASSET:-$(jq -er '.binaryArm64.asset' "$pin_file")}"
    OSV_ARM64_SHA256="${OSV_ARM64_SHA256:-$(jq -er '.binaryArm64.sha256' "$pin_file")}"
    SLSA_VERIFIER_ARM64_SHA256="${SLSA_VERIFIER_ARM64_SHA256:-$(jq -er '.verifierArm64.sha256' "$pin_file")}"
  fi
  OSV_ASSET="$OSV_ARM64_ASSET"
  OSV_SHA256="$OSV_ARM64_SHA256"
  SLSA_VERIFIER_SHA256="$SLSA_VERIFIER_ARM64_SHA256"
fi
for value in "$OSV_SHA256" "$OSV_PROVENANCE_SHA256" "$SLSA_VERIFIER_SHA256"; do
  if [[ ! "$value" =~ ^[0-9a-f]{64}$ ]]; then
    echo '::error::OSV supply-chain pins must be lowercase SHA-256 values.'
    exit 2
  fi
done

work_dir="$(mktemp -d "${RUNNER_TEMP:?}/osv-scanner.XXXXXX")"
provenance_asset="multiple.intoto.jsonl" # spellchecker:disable-line
binary="$work_dir/$OSV_ASSET"
provenance="$work_dir/$provenance_asset"
verifier="$work_dir/slsa-verifier"
results="$work_dir/results.sarif"

download() {
  curl --fail --show-error --location --proto '=https' \
    --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 180 \
    --retry 8 --retry-all-errors --retry-max-time 360 \
    --output "$2" "$1"
}
release="https://github.com/google/osv-scanner/releases/download/v${OSV_VERSION}"
download "$release/$OSV_ASSET" "$binary"
download "$release/$provenance_asset" "$provenance"
download \
  "https://github.com/slsa-framework/slsa-verifier/releases/download/v${SLSA_VERIFIER_VERSION}/${slsa_verifier_asset}" \
  "$verifier"

printf '%s  %s\n' "$OSV_SHA256" "$binary" | sha256sum --check --strict -
printf '%s  %s\n' "$OSV_PROVENANCE_SHA256" "$provenance" | sha256sum --check --strict -
printf '%s  %s\n' "$SLSA_VERIFIER_SHA256" "$verifier" | sha256sum --check --strict -
chmod 500 -- "$binary" "$verifier"
"$verifier" verify-artifact "$binary" \
  --provenance-path "$provenance" \
  --source-uri github.com/google/osv-scanner \
  --source-tag "v$OSV_VERSION"
version_output="$("$binary" --version)"
if [[ ! "$version_output" =~ (^|[^0-9])${OSV_VERSION//./\\.}([^0-9]|$) ]]; then
  echo "::error::Expected OSV-Scanner $OSV_VERSION, got: $version_output"
  exit 2
fi
echo "binary=$binary" >>"$GITHUB_OUTPUT"
echo "results=$results" >>"$GITHUB_OUTPUT"
echo "OSV-Scanner $OSV_VERSION passed checksum, provenance, source, and tag verification."
