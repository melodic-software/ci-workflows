#!/usr/bin/env bash
set -euo pipefail

if command -v hadolint >/dev/null 2>&1; then
  exit 0
fi

version="2.17.0"
sha256="f6b18723466c74b16396a3d9a7018a7822592978a7246ddb6f4e2de1357706b3"
sha256_arm64="10253e832d05a2a0abeae267260d2b046517b7e6249340f55672b6eb300f6ecf"
binary_name="hadolint-linux-x86_64"
if [[ "${RUNNER_ARCH:-}" == "ARM64" || "$(uname -m)" == "aarch64" || "$(uname -m)" == "arm64" ]]; then
  binary_name="hadolint-linux-arm64"
  sha256="$sha256_arm64"
fi
url="https://github.com/hadolint/hadolint/releases/download/v${version}/${binary_name}"
runtime_root="${RUNNER_TEMP:?}/ci-workflows/hadolint"
destination="${runtime_root}/hadolint"
github_path="${GITHUB_PATH:?GITHUB_PATH is not set}"

if [[ -x "$destination" ]]; then
  echo "$runtime_root" >>"$github_path"
  exit 0
fi

work="$(mktemp -d "${RUNNER_TEMP}/hadolint.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$runtime_root"

curl -q --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 120 \
  --retry 8 --retry-all-errors --retry-max-time 300 \
  --output "$work/$binary_name" -- "$url"

printf '%s  %s\n' "$sha256" "$work/$binary_name" |
  sha256sum --check --strict -
install -m 0755 -- "$work/$binary_name" "$destination"
actual="$("$destination" --version)"
[[ "$actual" == *"$version"* ]] || {
  echo "::error::Expected hadolint $version, got $actual." >&2
  exit 2
}
echo "$runtime_root" >>"$github_path"
