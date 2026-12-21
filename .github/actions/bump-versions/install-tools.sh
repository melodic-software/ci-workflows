#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map 'osslsigncode=INSTALL_OSSLSIGNCODE=false')"
  eval "$_merged_opts"
fi

: "${RUNNER_TEMP:?}"
: "${GITHUB_PATH:?}"
if [[ "${RUNNER_OS:-}" != Linux || ("${RUNNER_ARCH:-}" != X64 && "${RUNNER_ARCH:-}" != ARM64) ]]; then
  echo '::error::The version-bump tools need a Linux X64 or ARM64 runner.' >&2
  exit 2
fi

yq_version=v4.55.1
yq_sha256=6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9
yq_sha256_arm64=69d0349df0e6b6bcedc7261d4672c09169505fbbbce277e4a20dcec8ee7580e9
osslsigncode_deb=osslsigncode_2.8-2_amd64.deb
osslsigncode_sha256=1aee7be603102633e80b4c67cd939bba2e16a62813e4a3035696727783f632b0

bin_dir=$(mktemp -d "${RUNNER_TEMP%/}/version-bump-tools.XXXXXXXX")

fetch() {
  curl --fail --location --proto '=https' --silent --show-error \
    --connect-timeout 10 --max-time 120 \
    --retry 8 --retry-all-errors --retry-max-time 300 \
    --output "$2" -- "$1"
}

yq_asset=yq_linux_amd64
if [[ "${RUNNER_ARCH:-}" == ARM64 ]]; then
  yq_asset=yq_linux_arm64
  yq_sha256="$yq_sha256_arm64"
fi
fetch "https://github.com/mikefarah/yq/releases/download/${yq_version}/${yq_asset}" "$bin_dir/yq"
printf '%s  %s\n' "$yq_sha256" "$bin_dir/yq" | sha256sum --check --strict -
chmod 0755 "$bin_dir/yq"

if [[ "${INSTALL_OSSLSIGNCODE:-false}" == true ]]; then
  if [[ "${RUNNER_ARCH:-}" != X64 ]]; then
    echo '::error::osslsigncode archive package install requires a Linux X64 runner.' >&2
    exit 2
  fi
  deb="$bin_dir/$osslsigncode_deb"
  fetch "https://archive.ubuntu.com/ubuntu/pool/universe/o/osslsigncode/$osslsigncode_deb" "$deb"
  printf '%s  %s\n' "$osslsigncode_sha256" "$deb" | sha256sum --check --strict -
  dpkg-deb -x "$deb" "$bin_dir/deb"
  install -m 0755 "$bin_dir/deb/usr/bin/osslsigncode" "$bin_dir/osslsigncode"
  rm -rf -- "${bin_dir:?}/deb" "$deb"
  "$bin_dir/osslsigncode" --version
fi

printf '%s\n' "$bin_dir" >>"$GITHUB_PATH"
